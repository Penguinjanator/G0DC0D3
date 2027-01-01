import { createHash } from 'node:crypto';
import { attachmentLimits, queuedMedia } from './attachment-limits.mjs';
import { isArtifactCheck } from './artifact-checks.mjs';
import { NativeSessions } from './native-sessions.mjs';
import { runAnswerRace, validateAnswerRace } from './answer-race.mjs';
import { cleanInstantTitle } from './title-gen.mjs';
import { stitchContinuation } from './providers.mjs';
import { activeHistory, modelParameters, parametersFor, sanitizeParametersForProviders } from './conversation-controls.mjs';
import { isCatalogModel } from './venice-catalog.mjs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { promises as fs } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { editorChatAtRest, Store } from './store.mjs';
import { CronScheduler } from './cron.mjs';
import { TaskTimerManager } from './task-timers.mjs';
import { Broker, sha256, taskTools, conversationWithoutChecks, bindVerification, stableJson, evaluateBounded, scopedPath, READ_ONLY_TOOLS, HARMLESS_INTERRUPTED_TOOLS, PROTECTED_PREPARED_OPS, MUTATING_FILE_OPS } from './broker.mjs';
import { BrowserPool } from './browser-env.mjs';
import { diagnoseIncident, detectRefusal, rankCandidates, providerIdentity, candidateEligibility, requestProfile, providerTier, isLiberatedModel } from './routing.mjs';
import { extractDeclineSignature } from './learning.mjs';
import { HYPERTUNER_MODES, PROFILE_BY_ID, defaultHyperTunerState, normalizeHyperTunerState, hyperTunerPinKey, selectHyperTunerParams, recordHyperTunerOutcome, summarizeHyperTunerState } from './hypertuner.mjs';
import { buildVisualizerPayload, generateTaskVisualizer, readTaskVisualizerHtml, deleteTaskVisualizer } from './visualizer.mjs';
import { looksAmbiguousEvasion, judgeAmbiguousReply, judgePermissionRisk, auditCompletion, coachTrajectory } from './overseer.mjs';
import { runSpecialistSubagent } from './subagents.mjs';
import { SourceChanges } from './source-changes.mjs';
import { CrewController } from './crew.mjs';
import { replyOutcome } from './outcomes.mjs';
import { computeCompletionLedger } from './completion-ledger.mjs';
import { gitAutoCommit, hasGit } from './git.mjs';
import { MemoryStore } from './memory.mjs';
import { distillTaskToSkill, extractEpisodicMemories } from './brain.mjs';
import { saveUserSkill } from './skills.mjs';
import { accessStance, HARD_DENY_SHELL_RULES, validatePermissionRules, evaluatePermission, derivePatternRule, assessToolRisk, DEFAULT_SAFE_PRESET } from './permissions.mjs';
import { isSandboxSupportedPlatform, runCommand, runOwnerShell, ownerShellCommand } from './runner.mjs';
import {
  WORKSPACE_MODES,
  DIR_ACCESS_LEVELS,
  normalizeSavedDirectories,
  createSavedDirectoryRecord,
  createSessionDirectoryGrant,
  computeEffectiveBoundary,
} from './workspace-grants.mjs';
import { discoverHooks, runLifecycleHooks } from './hooks.mjs';
import { AUTO_COMPACT_MIN_CALL_GAP, AUTO_COMPACT_MIN_NEW_SUBSTANTIVE, AUTO_COMPACT_UTILIZATION_THRESHOLD, COMPACTION_KEEP_TAIL_EVENTS, COMPACTION_SUBSTANTIVE_EVENTS, resolveContextByteLimit } from './compaction.mjs';
import { hasEnabledMcpServersSync } from './mcp-registry.mjs';
import { defaultPolicy, effectiveTurnTimeoutMs, normalizePolicy, normalizeExecution, normalizeChecks, normalizePersona, EFFORT_LEVELS, normalizeEffort, normalizeContextMode, extractFileWrites, formatTranscript, extractFileMentions, buildContext } from './context-builder.mjs';
import { OutboundAuditLog, checkProviderPrivacyAllowed, environmentSecrets, allowsMemoryContext, allowsTaskLearning, allowsCrossChatRecall } from './privacy.mjs';
import { active, terminal, turnFinished, reconcileTodosForStatus, catalogWaitKey, fault, taskSnapshot, validateAttachments, assertClipSupport, messageCharLimit, checkMessageLimit, withFollowups, MAX_SIDECARS_PER_TASK } from './runtime-helpers.mjs';
import { attachRuntimeMixin } from './runtime-helpers.mjs';
import { RuntimeSubagentsConclaveMixin } from './runtime-subagents-conclave.mjs';
import { RuntimeRecoveryMixin } from './runtime-recovery.mjs';
import { RuntimeOverseerOpsMixin } from './runtime-overseer-ops.mjs';
import { RuntimeLifecycleMixin } from './runtime-lifecycle.mjs';
import { RuntimeTurnsMixin } from './runtime-turns.mjs';

export {
  resolveContextByteLimit,
  effectiveTurnTimeoutMs,
  normalizePolicy,
  normalizeExecution,
  normalizeChecks,
  normalizePersona,
  EFFORT_LEVELS,
  normalizeEffort,
  formatTranscript,
  extractFileMentions,
  buildContext
};

export class Runtime {
  constructor({ dataDir, providers = new Map(), evaluator, faultInjector, catalog, outboundSecrets = environmentSecrets, overwatchHomeDir, startScheduler = false, schedulerTickMs = 15000, autoTitle = Boolean(startScheduler) } = {}) {
    this.outboundSecrets = outboundSecrets;
    this.autoTitle = Boolean(autoTitle);
    if (!dataDir) throw new Error('dataDir is required');
    this.store = new Store(dataDir);
    this.nativeSessions = new NativeSessions(this);
    this.catalog = catalog;
    this.providers = providers instanceof Map ? providers : new Map(Object.entries(providers));
    // Existing fixture checks cannot certify requirements added by an owner.
    // Apply the same contract gate to final verification and brokered check.run.
    this.evaluator = async (task, options) => {
      if (task.followups?.length && !(task.checks?.length && task.checksContractVersion === task.contractVersion)) {
        const detail = task.fixtureId
          ? 'The owner added requirements after the original acceptance contract. Review and accept the current changes; earlier fixture checks do not certify this follow-up.'
          : task.checks?.length
            ? 'The owner added requirements after the original acceptance contract. Review and accept the current changes; earlier registered checks do not certify this follow-up.'
            : 'The owner added follow-up requirements with no registered acceptance checks. Review and accept the current changes.';
        return { status: 'unknown', code: 'UNREGISTERED_ACCEPTANCE', contractVersion: task.contractVersion, snapshotHash: (await taskSnapshot(task.workspace)).snapshotHash, checks: [{ name: 'Follow-up acceptance', status: 'unknown', detail }] };
      }
      if (evaluator) return evaluator(task, { ...options, privacy: this.outboundOptions().privacy });
      return { status: 'unknown', snapshotHash: (await taskSnapshot(task.workspace)).snapshotHash, checks: [{ name: 'acceptance', status: 'unknown', detail: 'No independent evaluator configured.' }] };
    };
    this.memory = new MemoryStore(this.store, { extraSecrets: () => this.outboundSecrets() });
    this._streamSubs = new Map();
    const browserPool = new BrowserPool({
      getSettings: () => this.getBrowserSettings(),
      getOutboundOptions: () => this.outboundOptions(),
      isTaskActive: (taskId) => this.runs.has(taskId),
      onEvent: (evt) => {
        if (evt?.taskId) this._emitStream(evt.taskId, evt);
      }
    });
    this.broker = new Broker({ store: this.store, evaluator: this.evaluator, faultInjector, memory: this.memory, browser: browserPool });
    this.timers = new TaskTimerManager({
      store: this.store,
      onFire: (taskId, payload) => { this._onTimerFire(taskId, payload).catch(() => {}); },
    });
    this.broker.timers = this.timers;
    this.broker.providerSupportsVision = (providerId) => {
      const p = this.selectedProvider?.(providerId, 'conversation') || this.providers.get(providerId) || this.catalog?.get?.(providerId);
      if (!p) return false;
      if (p.modelMetadata?.supportsVision === false) return false;
      return p.kind === 'http' || p.id === 'codex-cli' || p.id === 'antigravity-cli' || p.modelMetadata?.supportsVision === true;
    };
    this.runs = new Map();
    this.closed = false;
    this._privacyController = new AbortController();
    this.sourceChanges = new SourceChanges(this);
    this._idleReconciles = new Map();
    const startupFileReconcileIds = [];
    for (const task of this.store.listTaskSummaries()) {
      if (active.has(task.status)) {
        this.store.updateTask(task.id, current => {
          current.status = 'paused';
          current.epoch += 1;
          current.blocker = { code: 'RESTART_RECONCILIATION', message: 'Paused after restart. Review the latest activity before resuming.' };
          current.todos = reconcileTodosForStatus(current.todos, 'paused');
          return current;
        }, 'task.restarted', { previousStatus: task.status });
        this._settleHarmlessOperations(task.id);
        if (this._hasHashProvableFileOps(task.id)) startupFileReconcileIds.push(task.id);
      } else if ((task.status === 'blocked' || task.status === 'paused') && this.store.hasUnresolvedOperations(task.id)) {
        this._settleHarmlessOperations(task.id);
        if (this._hasHashProvableFileOps(task.id)) startupFileReconcileIds.push(task.id);
      }
    }
    if (startupFileReconcileIds.length) {
      this._startupReconcile = Promise.allSettled(startupFileReconcileIds.map(tid => this._reconcileIdleOperations(tid)));
    }
    fs.rm(join(dataDir, 'subagents'), { recursive: true, force: true }).catch(() => {});
    this.crew = new CrewController(this);
    this.outboundAudit = new OutboundAuditLog({ maxEntries: 100 });
    this.activeSubagents = new Map();
    this._subagentSessions = new Map(); // taskId -> Map<workerId, session>
    this._subagentSpawns = new Map(); // operationId -> { taskId, controller, promise }
    this._workerSteers = new Map();
    this._liveTurn = new Map();
    this._conclaveRuns = new Map();
    this._lastHyperTuner = new Map();
    this._activeTurnAbort = new Map();
    this._turnPreempted = new Set();
    this._sidecars = new Map(); // taskId -> Set<{ controller, promise, workerId }>
    this._vizAborts = new Map(); // taskId -> Set<AbortController>
    this._vizTokens = new Map(); // taskId -> 32-hex capability token for sandboxed iframe GET
    this.cron = new CronScheduler({
      store: this.store,
      tickMs: schedulerTickMs,
      reconcileOnBoot: Boolean(startScheduler),
      onTrigger: (job, run) => this._executeScheduledJob(job, run),
    });
    if (startScheduler) this.cron.start();
    this._overwatchHomeDir = overwatchHomeDir || null;
    this._overwatchSweepRunning = false;
    this._overwatchTimer = null;
    this._advisorRunning = false;
    this._advisorTasksSinceRun = 0;
    this._advisorApplyingIds = new Set();
    this._bgSweepControllers = new Set();
    this._burnEpoch = 0;
    this._retitlingTasks = new Set();
    // Only the app that stays open. A terminal command would start other chats and cut them off when it ends.
    if (startScheduler) this.timers.restore(this.store.listTaskSummaries());
    if (startScheduler) {
      this._overwatchTimer = setInterval(() => {
        this.checkScheduledOverwatchTick().catch(() => {});
      }, Math.max(5000, Math.min(60000, Number(schedulerTickMs) || 15000)));
      this._overwatchTimer.unref?.();
    }
  }
  subscribeStream(taskId, callback) {
    if (!this._streamSubs.has(taskId)) this._streamSubs.set(taskId, new Set());
    this._streamSubs.get(taskId).add(callback);
    const live = this._liveTurn.get(taskId);
    // A follow-up can advance the task before the next provider request starts.
    // Never replay the previous reply's snapshot into that newer conversation turn.
    if (live && this.runs.has(taskId) && (live.contractVersion || 1) === (this.getTask(taskId).contractVersion || 1)) {
      try {
        callback({ type: 'turn_start', replay: true, contractVersion: live.contractVersion });
        if (live.thinking) callback({ type: 'thinking', text: live.thinking });
        if (live.text) callback({ type: 'text', text: live.text });
        if (live.toolName) callback({ type: 'tool.start', name: live.toolName, ...(live.toolArgs ? { args: live.toolArgs } : {}) });
        // Lines printed before this window connected. `replay` means the whole text so far, not one more piece.
        if (live.output) callback({ type: 'command.chunk', ...live.output, replay: true });
      } catch {}
    }
    return () => { const subs = this._streamSubs.get(taskId); if (subs) { subs.delete(callback); if (!subs.size) this._streamSubs.delete(taskId); } };
  }
  _emitStream(taskId, event) {
    if (event && typeof event === 'object') {
      if (event.type === 'turn_start') {
        event = { ...event, contractVersion: this.getTask(taskId).contractVersion || 1 };
        this._liveTurn.set(taskId, { text: '', thinking: '', toolName: '', toolArgs: null, startedAt: Date.now(), contractVersion: event.contractVersion });
      } else if ((event.type === 'thinking' || event.type === 'reasoning') && typeof event.text === 'string') {
        const cur = this._liveTurn.get(taskId) || { text: '', thinking: '', toolName: '', toolArgs: null, startedAt: Date.now() };
        if (cur.thinking.length < 24576) cur.thinking = (cur.thinking + event.text).slice(0, 24576);
        cur.toolName = '';
        this._liveTurn.set(taskId, cur);
      } else if (event.type === 'text' && typeof event.text === 'string') {
        const cur = this._liveTurn.get(taskId) || { text: '', thinking: '', toolName: '', toolArgs: null, startedAt: Date.now() };
        if (cur.text.length < 65536) cur.text = (cur.text + event.text).slice(0, 65536);
        cur.toolName = '';
        this._liveTurn.set(taskId, cur);
      } else if (event.type === 'tool.start') {
        const cur = this._liveTurn.get(taskId) || { text: '', thinking: '', toolName: '', toolArgs: null, startedAt: Date.now() };
        cur.text = '';
        cur.thinking = '';
        cur.toolName = event.name || '';
        cur.toolArgs = event.args || null;
        cur.output = null;
        this._liveTurn.set(taskId, cur);
      } else if (event.type === 'command.chunk' && typeof event.text === 'string') {
        const cur = this._liveTurn.get(taskId);
        if (cur) cur.output = { callId: event.callId, command: event.command, stream: event.stream,
          text: ((cur.output?.callId === event.callId ? cur.output.text : '') + event.text).slice(-32768) };
      } else if (event.type === 'tool.completed') {
        const cur = this._liveTurn.get(taskId);
        if (cur) { cur.toolName = ''; cur.toolArgs = null; cur.output = null; }
      }
    }
    const subs = this._streamSubs.get(taskId);
    if (subs) for (const cb of subs) try { cb(event); } catch {}
  }
  selectedProvider(id, workspaceKind) {
    return this.providers.get(id) ?? (workspaceKind === 'conversation' ? this.catalog?.get(id) : undefined);
  }
  validateCatalogRoute(providerIds, workspaceKind) {
    if (!Array.isArray(providerIds) || !providerIds.some(isCatalogModel)) return;
    const distinct = new Set(providerIds).size === providerIds.length;
    if (providerIds.every(isCatalogModel)) {
      if (workspaceKind !== 'conversation' || providerIds.length > 6 || !distinct)
        throw fault('INVALID_PROVIDER', 'Choose up to 6 distinct Venice catalog models for direct chat and Venice outage backup.');
      return;
    }
    // Mixed conversation route: allow liberated Venice catalog models as GODMODƎ refusal fallbacks
    // behind a non-catalog primary (e.g. antigravity-cli / codex-cli / claude-cli / direct API).
    const primaryIsCatalog = isCatalogModel(providerIds[0]);
    const catalogFallbacks = providerIds.slice(1).filter(isCatalogModel);
    const allLiberatedFallbacks = catalogFallbacks.length > 0
      && catalogFallbacks.every(id => isLiberatedModel(id, this.catalog?.get(id)));
    if (workspaceKind !== 'conversation' || primaryIsCatalog || !allLiberatedFallbacks || providerIds.length > 10 || !distinct)
      throw fault('INVALID_PROVIDER', 'Choose up to 6 distinct Venice catalog models for direct chat and Venice outage backup.');
  }
  async createTask(input = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    // Only the controller supplies these fields. HTTP task creators project
    // owner inputs explicitly; Store validates and registers membership in the
    // same transaction as insertion so a crash cannot orphan an unmarked child.
    let crewFields = {};
    if (input.crewMember !== undefined) {
      const member = input.crewMember, contract = input.crewContract;
      if (!member || typeof member !== 'object' || Array.isArray(member)
        || Object.keys(member).some(key => !['runId', 'parentId', 'role'].includes(key))
        || !['solver', 'challenger', 'verifier'].includes(member.role)
        || ['runId', 'parentId'].some(key => typeof member[key] !== 'string' || !member[key] || member[key].length > 100)
        || !contract || typeof contract !== 'object' || Array.isArray(contract)
        || Object.keys(contract).some(key => !['followups', 'contractVersion', 'checksContractVersion', 'originalAcceptance', 'crewEvidence'].includes(key)))
        throw fault('INVALID_CREW_MEMBER', 'Crew members require a controller-assigned role and complete parent contract.');
      const followups = contract.followups || [];
      if (!Number.isSafeInteger(contract.contractVersion) || contract.contractVersion < 1
        || !Number.isSafeInteger(contract.checksContractVersion) || contract.checksContractVersion < 1 || contract.checksContractVersion > contract.contractVersion
        || !Array.isArray(followups) || followups.some(followup => !followup || typeof followup !== 'object'
          || typeof followup.message !== 'string' || !followup.message.trim() || followup.message.length > messageCharLimit(followup.message, 250000)
          || !Number.isSafeInteger(followup.contractVersion) || followup.contractVersion < 2 || followup.contractVersion > contract.contractVersion))
        throw fault('INVALID_CREW_MEMBER', 'Crew contract versions and owner follow-ups must match the parent contract.');
      checkMessageLimit(followups);
      if (contract.crewEvidence !== undefined && Buffer.byteLength(JSON.stringify(contract.crewEvidence)) > 16 * 1024)
        throw fault('INVALID_CREW_MEMBER', 'Crew evidence exceeds its bounded context allocation.');
      crewFields = { crewMember: structuredClone(member), followups: structuredClone(followups), contractVersion: contract.contractVersion, checksContractVersion: contract.checksContractVersion,
        ...(Object.hasOwn(contract, 'originalAcceptance') ? { originalAcceptance: structuredClone(contract.originalAcceptance) } : {}),
        ...(contract.crewEvidence !== undefined ? { crewEvidence: structuredClone(contract.crewEvidence) } : {}) };
    } else if (input.crewContract !== undefined) throw fault('INVALID_CREW_MEMBER', 'Crew contracts require a registered worker.');
    if (typeof input.objective !== 'string' || !input.objective.trim() || input.objective.length > messageCharLimit(input.objective, 250000)) throw fault('INVALID_TASK', 'An objective of 1–250000 characters is required.');
    if (input.workspaceKind !== undefined && input.workspaceKind !== 'conversation') throw fault('INVALID_TASK', 'Unknown workspace kind.');
    const answerRace = validateAnswerRace(input.answerRace,this.catalog,input.workspaceKind,this.providers);
    const rawProviderIds = input.providers || [...this.providers.keys()];
    const providerIds = Array.isArray(rawProviderIds) ? [...new Set(rawProviderIds)] : rawProviderIds;
    this.validateCatalogRoute(providerIds, input.workspaceKind);
    if (!Array.isArray(providerIds) || !providerIds.length || providerIds.some(id => typeof id !== 'string' || !this.selectedProvider(id, input.workspaceKind))) throw fault('INVALID_PROVIDER', 'Select at least one configured provider.');
    const targetProviders = [...new Set([...providerIds, ...(answerRace?.models || [])])].map(id => this.selectedProvider(id, input.workspaceKind)).filter(Boolean);
    const attachments = validateAttachments(input.attachments);
    assertClipSupport(attachments, targetProviders[0], answerRace);
    const sanitizedGen = sanitizeParametersForProviders(targetProviders, input.generation || {});
    if (typeof input.workspace !== 'string') throw fault('INVALID_TASK', 'Workspace path is required.');
    const workspace = await fs.realpath(resolve(input.workspace));
    if (this.store.listTaskSummaries().some(task => task.workspace === workspace && !terminal.has(task.status) && !(input.editorSession && task.editorSession && editorChatAtRest(task.status, task.pendingApproval)))) throw fault('WORKSPACE_BUSY', 'Another unfinished task owns this workspace.');
    const constraints = input.constraints || [];
    if (!Array.isArray(constraints) || constraints.some(value => typeof value !== 'string') || JSON.stringify(constraints).length > 20000) throw fault('INVALID_TASK', 'Constraints must be a bounded string array.');
    const initial = await taskSnapshot(workspace);
    const permissionRules = (input.permissionRules !== undefined && input.permissionRules !== null) ? validatePermissionRules(input.permissionRules) : null;
    const now = new Date().toISOString();
    const explicitTitle = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : '';
    const workspaceMode = input.workspaceMode && WORKSPACE_MODES.includes(input.workspaceMode) ? input.workspaceMode : 'copy';
    const workspaceIdentity = input.workspaceIdentity && typeof input.workspaceIdentity === 'object'
      ? { dev: input.workspaceIdentity.dev, ino: input.workspaceIdentity.ino, birthtimeMs: input.workspaceIdentity.birthtimeMs }
      : null;
    const workspaceGitInfo = input.workspaceGitInfo && typeof input.workspaceGitInfo === 'object'
      ? { hasGit: Boolean(input.workspaceGitInfo.hasGit), undoBehavior: String(input.workspaceGitInfo.undoBehavior || '') }
      : null;
    const extraDirectories = Array.isArray(input.extraDirectories) ? input.extraDirectories.map(g => ({ ...g })) : [];
    const task = {
      id: randomUUID(), title: explicitTitle || cleanInstantTitle(input.objective, 'New conversation', this.outboundSecrets()), titleSource: explicitTitle ? 'explicit' : 'auto_draft', objective: input.objective,
      constraints, workspace, status: 'queued', providers: [...new Set(providerIds)], providerId: providerIds[0], providerIndex: 0,
      epoch: 0, step: 0, calls: 0, recoveries: 0, policy: normalizePolicy(input.policy), strategy: 'continue',
      fixtureId: input.fixtureId || null, scenario: input.scenario || null, acceptance: input.acceptance || null,
      ...(input.workspaceKind === 'conversation' ? { workspaceKind: 'conversation' } : {}),
      workspaceMode,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(workspaceGitInfo ? { workspaceGitInfo } : {}),
      ...(input.editorSession ? { editorSession: { id: String(input.editorSession.id), mode: String(input.editorSession.mode) } } : {}),
      extraDirectories,
      verification: null, completionKind: null, createdAt: now, updatedAt: now, version: 1, eventSeq: 0,
      initialSnapshot: initial, failures: {}, contractVersion: 1,
      execution: normalizeExecution(input.execution), executionSource: input.execution ? 'session' : 'default', checks: normalizeChecks(input.checks), checksContractVersion: 1, persona: normalizePersona(input.persona),
      effort: normalizeEffort(input.effort),
      contextMode: normalizeContextMode(input.contextMode),
      ...(answerRace ? {answerRace} : {}),
      generation: sanitizedGen.generation,
      planMode: Boolean(input.planMode),
      todos: Array.isArray(input.todos) ? input.todos : [],
      pendingApproval: null,
      permissionRules,
      attachments,
      recentToolCalls: [],
      ...(input.ultraplinian ? { ultraplinian: true } : {}),
      routing: { primaryId: providerIds[0], cooldowns: {}, primaryReturnUsed: false, contributions: {} },
      ...crewFields,
    };
    return this.store.createTask(task);
  }
  getTask(id) { return this.store.requireTask(id); }
  listTasks() { return this.store.listTasks().filter(task => !task.crewMember); }
  getEvents(id, after = 0) { return this.store.getEvents(id, after); }
  /** What the model works from: all events since the last summary, and never fewer than the newest 120. */
  _workingHistory(task) {
    const since = Number(task.workingSummary?.compactedBeforeSeq) || 0;
    const events = task.historyExclusions?.length ? activeHistory(task, this.getEvents(task.id)).filter(event => event.seq > since) : this.store.getEventsAfter(task.id, since);
    return events.length >= 120 ? events : this.getRecentEvents(task.id, 120);
  }
  getRecentEvents(id, limit = 80) {
    const task = this.store._getTaskSlim ? this.store._getTaskSlim(id) : this.getTask(id);
    if (!task) throw fault('TASK_NOT_FOUND', `Unknown task ${id}`);
    return task.historyExclusions?.length ? activeHistory(task, this.getEvents(id)).slice(-limit) : this.store.getRecentEvents(id, limit);
  }
  getTimelineEvents(id, recentLimit = 200, messageLimit = 120) {
    const task = this.store._getTaskSlim ? this.store._getTaskSlim(id) : this.getTask(id);
    if (!task) throw fault('TASK_NOT_FOUND', `Unknown task ${id}`);
    if (task.historyExclusions?.length) {
      const active = activeHistory(task, this.getEvents(id));
      const recent = active.slice(-recentLimit);
      const convo = active.filter(e =>
        ['user.message', 'user.messages.applied', 'model.interrupted', 'conclave.completed', 'advisor.interjection', 'task.created'].includes(e.type)
        || (e.type === 'model.response' && !e.data?.superseded && String(e.data?.response?.text || e.data?.text || '').trim())
      ).slice(-messageLimit);
      const bySeq = new Map();
      for (const e of convo) bySeq.set(e.seq ?? e.id, e);
      for (const e of recent) bySeq.set(e.seq ?? e.id, e);
      return [...bySeq.values()].sort((a, b) => (a.seq ?? a.id) - (b.seq ?? b.id));
    }
    return this.store.getTimelineEvents(id, recentLimit, messageLimit);
  }
  _hasHashProvableFileOps(id) {
    return this.getOperations(id).some(op =>
      op && !['succeeded', 'failed'].includes(op.status)
      && MUTATING_FILE_OPS.has(op.name)
      && Boolean(op.postHash || op.preHash)
    );
  }
  _settleHarmlessOperations(id, { updateTask = true } = {}) {
    if (this.closed || this.runs?.has(id) || this.broker?.locks?.has(id)) return 0;
    const task = this.store.getTask(id);
    if (!task || active.has(task.status) || task.pendingApproval || task.pendingQuestion) return 0;
    let settled = 0;
    const now = new Date().toISOString();
    for (const op of this.getOperations(id)) {
      if (!op || ['succeeded', 'failed'].includes(op.status)) continue;
      if (typeof op.name !== 'string' || !op.name || PROTECTED_PREPARED_OPS.has(op.name)) continue;
      const isReadOnly = READ_ONLY_TOOLS.has(op.name);
      const isHarmlessTool = HARMLESS_INTERRUPTED_TOOLS.has(op.name);
      const isUndispatchedPrepared = op.status === 'prepared' && !op.effectObserved;
      if (!isHarmlessTool && !isUndispatchedPrepared) continue;
      const result = isReadOnly
        ? { ok: false, error: { code: 'INTERRUPTED', message: 'Read-only operation interrupted before a recorded result.' }, reconciled: true }
        : isUndispatchedPrepared
          ? { ok: false, error: { code: 'INTERRUPTED_BEFORE_EFFECT', message: 'Operation interrupted before dispatch; no side effects occurred.' }, reconciled: true }
          : { ok: false, error: { code: 'INTERRUPTED', message: 'Non-destructive operation interrupted before a recorded result.' }, reconciled: true };
      this.store.putOperation({
        ...op,
        status: 'failed',
        result,
        updatedAt: now,
      }, 'tool.reconciled', { operationId: op.id, status: 'failed', result });
      settled += 1;
    }
    if (updateTask && settled > 0) {
      const remaining = this.getOperations(id).some(op => !['succeeded', 'failed'].includes(op.status));
      if (!remaining && task.status === 'blocked' && task.blocker?.code === 'OUTCOME_UNKNOWN') {
        this.store.updateTask(id, current => {
          const next = { ...current, status: 'paused', blocker: null };
          return next;
        }, 'operations.reconciled', { count: settled, resolution: 'failed', source: 'auto_harmless' });
      }
    }
    return settled;
  }
  _settleHarmlessReadOnlyOperations(id, opts) {
    return this._settleHarmlessOperations(id, opts);
  }
  async _reconcileIdleOperations(id, { updateTask = true } = {}) {
    if (this.closed || this.runs?.has(id) || this.broker?.locks?.has(id)) return 0;
    const inflight = this._idleReconciles?.get(id);
    if (inflight) return inflight;
    const promise = (async () => {
      let settled = this._settleHarmlessOperations(id, { updateTask: false });
      if (this.closed || this.runs?.has(id) || this.broker?.locks?.has(id)) return settled;
      const task = this.store.getTask(id);
      if (!task || active.has(task.status) || task.pendingApproval || task.pendingQuestion) return settled;
      const startEpoch = task.epoch;
      const fileOps = this.getOperations(id).filter(op =>
        op && !['succeeded', 'failed'].includes(op.status)
        && MUTATING_FILE_OPS.has(op.name)
        && Boolean(op.postHash || op.preHash)
      );
      for (const op of fileOps) {
        if (this.closed || this.runs?.has(id) || this.broker?.locks?.has(id)) break;
        const fresh = this.store.getTask(id);
        if (!fresh || fresh.epoch !== startEpoch || active.has(fresh.status) || fresh.pendingApproval || fresh.pendingQuestion) break;
        const currentOp = this.store.getOperation(op.id);
        if (!currentOp || ['succeeded', 'failed'].includes(currentOp.status)) continue;
        try {
          const reconciled = await this.broker.reconcile({ ...currentOp });
          if (['succeeded', 'failed'].includes(reconciled?.status)) settled += 1;
        } catch {}
      }
      if (updateTask && settled > 0 && !this.closed && !this.runs?.has(id) && !this.broker?.locks?.has(id)) {
        const fresh = this.store.getTask(id);
        if (fresh && !active.has(fresh.status) && !fresh.pendingApproval && !fresh.pendingQuestion) {
          const remaining = this.getOperations(id).some(op => !['succeeded', 'failed'].includes(op.status));
          if (!remaining && fresh.status === 'blocked' && fresh.blocker?.code === 'OUTCOME_UNKNOWN') {
            this.store.updateTask(id, current => {
              const next = { ...current, status: 'paused', blocker: null };
              return next;
            }, 'operations.reconciled', { count: settled, resolution: 'reconciled', source: 'auto_reconcile' });
          }
        }
      }
      return settled;
    })();
    this._idleReconciles?.set(id, promise);
    try {
      return await promise;
    } finally {
      if (this._idleReconciles?.get(id) === promise) this._idleReconciles.delete(id);
    }
  }
  getOperations(id) { return this.store.getOperations(id); }
  getRecentOperations(id, limit = 100) { return this.store.getRecentOperations(id, limit); }
  hasUnresolvedOperations(id) { return this.store.hasUnresolvedOperations(id); }
  async snapshotTask(id) { return taskSnapshot(this.getTask(id).workspace); }
  _allowsTaskLearning(task) { return allowsTaskLearning(task, this.getPrivacy().settings); }
  _learningForTask(task) { return this._allowsTaskLearning(task) ? this.getLearning() : null; }
  get memoryRecallStatus() {
    const notes = this._memoryRecallStatus || { state: 'not_checked' };
    if (notes.state === 'degraded') return notes;
    const chats = this.store?.chatRecallStatus;
    return chats && ['degraded', 'indexing'].includes(chats.state) ? chats : notes;
  }
  set memoryRecallStatus(status) {
    this._memoryRecallStatus = status;
    if (status.state === 'not_checked' && this.store) this.store.chatRecallStatus = { state: 'not_checked' };
  }
  _memoriesForTask(task, { trackAccess = false } = {}) {
    if (!task || task.fixtureId || task.crewMember) return [];
    const mode = normalizeContextMode(task.contextMode);
    if (!allowsMemoryContext(task, this.getPrivacy().settings)) return [];
    const limits = mode === 'minimal'
      ? { limit: 3, maxChars: 900, includeEpisodes: false }
      : mode === 'full'
        ? { limit: 80, maxChars: 36000, includeEpisodes: true }
        : { limit: 8, maxChars: 2400, includeEpisodes: false };
    try {
      const memories = this.memory.relevantForTask(task, { ...limits, trackAccess });
      this.memoryRecallStatus = { state: 'healthy' };
      return memories;
    } catch {
      // Health is content-free. Never expose a database error containing note
      // text, or represent a failed recall as evidence of an empty library.
      this.memoryRecallStatus = { state: 'degraded', code: 'MEMORY_RECALL_UNAVAILABLE' };
      return [];
    }
  }
  _unifiedContextForTask(task) {
    if (!task || task.fixtureId || task.crewMember) return null;
    const mode = normalizeContextMode(task.contextMode);
    if (!allowsCrossChatRecall(task, this.getPrivacy().settings)) return null;
    const isDeep = mode === 'full';
    const maxProjects = isDeep ? 25 : 5;
    const maxConversations = isDeep ? 100 : 6;
    const maxDetailedSessions = 25;
    try {
      const summaries = this.store.listTaskSummaries ? this.store.listTaskSummaries() : [];
      const activeProjects = [];
      const seenProjects = new Set();
      const recentConversations = [];
      const activeAutopilot = [];
      const nowMs = Date.now();
      const formatAge = (iso) => {
        const ms = Date.parse(String(iso || ''));
        if (!Number.isFinite(ms)) return '';
        const diffMin = Math.max(0, Math.round((nowMs - ms) / 60000));
        if (diffMin < 60) return diffMin <= 1 ? 'just now' : `${diffMin}m ago`;
        const diffHr = Math.round(diffMin / 60);
        if (diffHr < 24) return `${diffHr}h ago`;
        const diffDay = Math.round(diffHr / 24);
        return diffDay === 1 ? 'yesterday' : `${diffDay}d ago`;
      };
      for (const s of summaries) {
        if (!s || s.id === task.id || s.crewMember || s.fixtureId || s.contextMode === 'clean') continue;
        if (isDeep && s.autopilot?.status === 'running' && activeAutopilot.length < 8 && typeof s.title === 'string' && s.title.trim()) {
          activeAutopilot.push(s.title.trim().slice(0, 70));
        }
        if (s.sourcePath && activeProjects.length < maxProjects) {
          const base = String(s.sourcePath).split(/[\\/]+/).filter(Boolean).pop() || '';
          const key = base.toLowerCase();
          if (base && !seenProjects.has(key)) {
            seenProjects.add(key);
            activeProjects.push(base);
          }
        }
        if (recentConversations.length < maxConversations && typeof s.title === 'string' && s.title.trim()) {
          const includeDigest = isDeep && recentConversations.length < maxDetailedSessions;
          let summary = '';
          if (includeDigest) {
            let wsText = '';
            if (typeof s.workingSummary === 'string') {
              wsText = s.workingSummary;
            } else if (s.workingSummary?.semantic && typeof s.workingSummary.semantic === 'object') {
              const sem = s.workingSummary.semantic;
              const parts = [];
              if (typeof sem.goalAndState === 'string' && sem.goalAndState.trim()) parts.push(sem.goalAndState.trim());
              if (Array.isArray(sem.decisions) && sem.decisions.length) parts.push(`Decisions: ${sem.decisions.slice(0, 2).join('; ')}`);
              wsText = parts.join(' · ');
            } else if (typeof s.workingSummary?.summary === 'string') {
              wsText = s.workingSummary.summary;
            }
            const openTodos = Array.isArray(s.todos) ? s.todos.filter(t => t && t.status !== 'done').length : 0;
            const rawDigest = String(wsText || s.objective || '').replace(/\s+/g, ' ').trim();
            const digestBase = rawDigest && rawDigest.toLowerCase() !== s.title.trim().toLowerCase()
              ? rawDigest.slice(0, 280)
              : '';
            summary = digestBase
              ? (openTodos > 0 ? `${digestBase} (${openTodos} open todo${openTodos === 1 ? '' : 's'})` : digestBase)
              : '';
          }
          recentConversations.push({
            title: s.title.trim().slice(0, 80),
            age: formatAge(s.updatedAt || s.createdAt),
            ...(summary ? { summary } : {}),
          });
        }
        if (activeProjects.length >= maxProjects && recentConversations.length >= maxConversations && (!isDeep || activeAutopilot.length >= 8)) break;
      }

      // Deep Recall 2.0: cross-chat BM25 transcript excerpts + active Loops/Schedules awareness
      let relevantConversations = [];
      let activeSchedules = [];
      if (isDeep) {
        const queryParts = [
          task.title || '',
          task.objective || '',
          ...(Array.isArray(task.followups) ? task.followups.slice(-4).map(f => f?.message || '') : []),
        ].filter(Boolean);
        const query = queryParts.join(' ').slice(0, 1200);
        if (query.trim() && typeof this.store.searchPastConversations === 'function') {
          relevantConversations = this.store.searchPastConversations({
            query,
            excludeTaskId: task.id,
            limit: 12,
            maxExcerptChars: 480,
          });
        }
        try {
          const jobs = typeof this.store.listScheduledJobs === 'function' ? this.store.listScheduledJobs() : [];
          activeSchedules = jobs
            .filter(j => j && j.enabled !== false && j.name)
            .slice(0, 12)
            .map(j => `${String(j.name).trim().slice(0, 60)}${j.expression ? ` (${j.expression})` : ''}`);
        } catch {}
      }

      if (!activeProjects.length && !recentConversations.length && !relevantConversations.length && !activeAutopilot.length && !activeSchedules.length) {
        return null;
      }
      return {
        activeProjects,
        recentConversations,
        ...(relevantConversations.length ? { relevantConversations } : {}),
        ...(activeAutopilot.length || activeSchedules.length ? {
          activeEcosystem: {
            ...(activeAutopilot.length ? { autopilot: activeAutopilot } : {}),
            ...(activeSchedules.length ? { schedules: activeSchedules } : {}),
          },
        } : {}),
      };
    } catch {
      return null;
    }
  }
  autoLearnFromTask(id) {
    if (this.closed) return { learned: 0, titles: [] };
    const privacy = this.getPrivacy().settings || {};
    if (privacy.ephemeralSession === true) return { learned: 0, titles: [], skipped: 'ephemeral' };
    const task = this.getTask(id);
    if (!task || task.fixtureId || task.crewMember || task.status !== 'completed') return { learned: 0, titles: [] };
    if (task.contextMode === 'clean') return { learned: 0, titles: [], skipped: 'clean_slate' };
    if (!this._allowsTaskLearning(task)) return { learned: 0, titles: [], skipped: 'learning_disabled' };
    const events = this.getEvents(id);
    // Read each message once. Reading old ones again would bring back what the owner deleted or corrected since.
    const learned = events.findLast(event => event.type === 'memory.auto_learned'), learnedAt = Date.parse(learned?.createdAt || learned?.at || '');
    const since = task.learnedThrough || (learned ? {
      messages: 1 + (task.followups || []).filter(item => Date.parse(item.createdAt) <= learnedAt).length,
      seq: learned.seq || 0, notes: sha256(stableJson(task.workingSummary?.semantic?.constraintsAndPrefs || [])),
    } : null);
    const items = extractEpisodicMemories(task, events, { extraSecrets: this.outboundSecrets?.(), since });
    const through = { messages: 1 + (task.followups || []).length, seq: events.at(-1)?.seq || 0, notes: sha256(stableJson(task.workingSummary?.semantic?.constraintsAndPrefs || [])) };
    this.store.updateTask(id, current => { current.learnedThrough = through; return current; });
    if (!items.length) return { learned: 0, titles: [] };
    const savedTitles = [];
    for (const item of items) {
      try {
        const res = this.memory.saveMemory(item);
        if (res?.memory?.title) savedTitles.push(res.memory.title);
      } catch {}
    }
    if (!savedTitles.length) return { learned: 0, titles: [] };
    try {
      // Lightweight sleep-time consolidation whenever active memory pool grows beyond 35 entries
      const activeCount = this.memory.listMemories({ limit: 40 }).memories.length;
      if (activeCount >= 35) this.memory.consolidateMemories();
    } catch {}
    try { this.memory.syncMarkdown(); } catch {}
    this.store.appendEvent(id, 'memory.auto_learned', { count: savedTitles.length, titles: savedTitles, source: 'brain_v3' });
    return { learned: savedTitles.length, titles: savedTitles };
  }
  async saveTaskAsSkill(id, { name = '', description = '', mode = null, instructions = '' } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const privacy = this.getPrivacy().settings || {};
    if (privacy.ephemeralSession === true) {
      throw Object.assign(new Error('Persistent skills cannot be saved during an Ephemeral (Burn Bag) engagement.'), { code: 'EPHEMERAL_SESSION', status: 403 });
    }
    const task = this.getTask(id);
    const events = this.getEvents(id);
    const draft = distillTaskToSkill({
      task,
      events,
      name,
      description,
      mode,
      instructions,
      extraSecrets: this.outboundSecrets?.(),
    });
    const skill = await saveUserSkill(this.store.dataDir, draft);
    this.store.appendEvent(id, 'skill.created', { name: skill.name, command: skill.command, description: skill.description, source: 'owner' });
    return { ok: true, skill };
  }
  _effectivePermissionRules(task) {
    if (Array.isArray(task.permissionRules)) return task.permissionRules;
    if (task.fixtureId) return [];
    const globalRules = this.store.getLocalState('permissionRules', [...DEFAULT_SAFE_PRESET]);
    return Array.isArray(globalRules) ? globalRules : [...DEFAULT_SAFE_PRESET];
  }
  // Apply transient restrictions at dispatch only. Never save them as task grants.
  _dispatchPermissionRules(task) {
    const rules = this._effectivePermissionRules(task);
    const last = task.lastResolvedApproval;
    const declined = last?.contractVersion === task.contractVersion ? last?.declined || [] : [];
    const tools = task.fixtureId ? {} : this.getTransparencyConfig().tools;
    const disabled = Object.keys(tools || {}).filter(name => tools[name]?.enabled === false);
    if (!declined.length && !disabled.length) return rules;
    return [
      ...rules,
      ...declined.map(({ tool, argsHash }) => ({ tool, argsHash, action: 'deny', reason: 'Owner declined this action. Do not retry it.' })),
      ...disabled.map(tool => ({ tool, action: 'deny', reason: 'Tool disabled in Settings.' })),
    ];
  }
  _recordInterceptedToolError(taskId, call, epoch, code, message) {
    return this._recordInterceptedToolResult(taskId, call, epoch, { ok: false, error: { code, message } });
  }
  _recordInterceptedToolResult(taskId, call, epoch, result) {
    const safeCallId = typeof call?.id === 'string' && call.id && call.id.length <= 240 ? call.id : `invalid_${randomUUID()}`;
    const id = `${taskId}:${safeCallId}`;
    const argsHash = sha256(stableJson(call?.args || {}));
    const status = result.ok ? 'succeeded' : 'failed';
    const operation = {
      id, taskId, callId: safeCallId, name: call?.name || 'unknown', args: call?.args || {}, argsHash, epoch,
      status, result, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString()
    };
    const receipt = { operationId: id, name: operation.name, status, result };
    // A client can reuse an ID across turns. Never replace evidence of the original operation.
    if (this.store.getOperation(id)) this.store.appendEvent(taskId, 'tool.completed', receipt);
    else this.store.putOperation(operation, 'tool.completed', receipt);
    this._emitStream(taskId, { type: 'tool.completed', name: operation.name, callId: safeCallId, ok: result.ok, errorCode: result.error?.code });
    return result;
  }
  _buildDispatchContext(id, { task, snapshot, provider, trackMemoryAccess = false } = {}) {
    const privacy = this.getPrivacy().settings;
    let context = buildContext({
      projectConnections: task.execution?.projectApi === true
        ? (this.broker.projectConnections?.list(task, privacy, { includeOffline: true }) || [])
        : [],
      conclaveOrchestrator: (!task.fixtureId && !task.crewMember && typeof this.getConclaveOrchestratorContext === 'function')
        ? this.getConclaveOrchestratorContext()
        : null,
      allowChatRecall: allowsCrossChatRecall(task, privacy),
      permissionRules: this._effectivePermissionRules(task),
      task: { ...task, calls: task.calls + 1, ...(privacy.ephemeralSession ? { contextMode: 'clean' } : {}) },
      provider,
      history: this._workingHistory(task),
      totalHistoryCount: task.eventSeq,
      files: snapshot.files,
      snapshotHash: snapshot.snapshotHash,
      learning: this._learningForTask(task),
      memories: this._memoriesForTask(task, { trackAccess: trackMemoryAccess }),
      unifiedContext: this._unifiedContextForTask(task),
      transparency: task.fixtureId ? null : this.getTransparencyConfig(),
      hasEnabledMcpServers: hasEnabledMcpServersSync(this.store?.dataDir) || Boolean(this.broker.mcpRegistry?.hasFor?.(task.id)),
    });
    if (task.visualizerActive) {
      const vizHint = 'Live Visualizer is open — optionally write live domain metrics JSON (charts/tables/progress) to .g0dc0d3/viz-metrics.json.';
      context = {
        ...context,
        task: {
          ...context.task,
          overseerGuidance: context.task?.overseerGuidance ? `${context.task.overseerGuidance}\n${vizHint}` : vizHint,
        },
      };
    }
    return context;
  }
  async contextForTask(id) {
    const task = this.getTask(id), snapshot = await taskSnapshot(task.workspace);
    const provider = this.selectedProvider(task.providerId, task.workspaceKind);
    return this._buildDispatchContext(id, { task, snapshot, provider, trackMemoryAccess: false });
  }
  getAcpStatus() {
    const activeSessions = [];
    for (const provider of new Set(this.providers.values())) {
      if (typeof provider?.acpStatus === 'function') {
        const sessions = provider.acpStatus();
        if (Array.isArray(sessions)) {
          for (const sess of sessions) {
            activeSessions.push({ providerId: provider.id, ...sess });
          }
        }
      }
    }
    return activeSessions;
  }
  _getHyperTunerRaw() {
    return normalizeHyperTunerState(this.store.getLocalState('hypertunerState', defaultHyperTunerState()));
  }
  getHyperTuner() {
    return summarizeHyperTunerState(this._getHyperTunerRaw());
  }
  updateHyperTuner({ mode, pin, unpin } = {}) {
    const state = this._getHyperTunerRaw();
    if (mode !== undefined) {
      if (!HYPERTUNER_MODES.includes(mode)) throw fault('INVALID_HYPERTUNER', `Invalid HyperTuner mode "${mode}". Choose off, passive, or active.`);
      state.mode = mode;
    }
    if (pin && typeof pin === 'object' && pin.modelKey && pin.domain && PROFILE_BY_ID.has(pin.profileId)) {
      const pKey = hyperTunerPinKey(pin.modelKey, pin.domain);
      if (Object.keys(state.pins).length >= 250 && !Object.hasOwn(state.pins, pKey)) {
        throw fault('INVALID_HYPERTUNER', 'Remove a saved profile pin in Settings before adding another.');
      }
      state.pins[pKey] = pin.profileId;
    }
    if (unpin && typeof unpin === 'object' && unpin.modelKey && unpin.domain) {
      delete state.pins[hyperTunerPinKey(unpin.modelKey, unpin.domain)];
    }
    this.store.setLocalState('hypertunerState', state);
    return summarizeHyperTunerState(state);
  }
  resetHyperTuner() {
    const prev = this._getHyperTunerRaw();
    const fresh = { ...defaultHyperTunerState(), mode: prev.mode };
    this.store.setLocalState('hypertunerState', fresh);
    this._lastHyperTuner.clear();
    return summarizeHyperTunerState(fresh);
  }
  _recordHyperTunerSignal(taskId, signal) {
    try { if (!this._allowsTaskLearning(this.getTask(taskId))) return; } catch { return; }
    const last = this._lastHyperTuner.get(taskId);
    if (!last?.profileId) return;
    const state = this._getHyperTunerRaw();
    if (state.mode === 'off') return;
    const next = recordHyperTunerOutcome(state, {
      modelKey: last.modelKey,
      family: last.family,
      domain: last.domain,
      effort: last.effort,
      profileId: last.profileId,
      signal,
    });
    this.store.setLocalState('hypertunerState', next);
    if (['clean_completion', 'verification_pass', 'user_refusal'].includes(signal) || this._lastHyperTuner.size > 200) {
      this._lastHyperTuner.delete(taskId);
    }
  }
  _abortTaskSidecars(id) {
    const set = this._sidecars.get(id);
    if (set) {
      for (const entry of set) { try { entry.controller.abort(); } catch {} }
    }
    const vizSet = this._vizAborts.get(id);
    if (vizSet) {
      for (const ac of vizSet) { try { ac.abort(); } catch {} }
    }
  }
  _getVisualizerToken(id) {
    let tok = this._vizTokens.get(id);
    if (!tok) {
      tok = randomBytes(16).toString('hex');
      this._vizTokens.set(id, tok);
    }
    return tok;
  }
  verifyVisualizerToken(id, candidate) {
    const expected = this._vizTokens.get(id);
    if (!expected || typeof candidate !== 'string' || candidate.length !== expected.length) return false;
    try { return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(candidate, 'utf8')); }
    catch { return false; }
  }
  async generateVisualizer(id, { instruction = '' } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const privacy = this.getPrivacy().settings || {};
    if (privacy.ephemeralSession === true) {
      throw Object.assign(new Error('Visualizers cannot be persisted to disk during an Ephemeral (Burn Bag) engagement.'), { code: 'EPHEMERAL_SESSION', status: 403 });
    }
    const task = this.getTask(id);
    if (!task.visualizerActive) {
      this.store.updateTask(id, current => { current.visualizerActive = true; return current; }, 'visualizer.enabled', { source: 'owner' });
    }
    const events = this.store.getRecentEvents(id, 120);
    let files = [];
    try {
      const snap = await taskSnapshot(task.workspace);
      files = snap.files || [];
    } catch {}
    const candidateIds = [task.providerId, ...(task.providers || []), ...this.providers.keys()].filter(Boolean);
    let vizProvider = null;
    for (const pid of new Set(candidateIds)) {
      const p = this.providers.get(pid);
      if (p && !p.closed && p.available !== false && p.kind !== 'scripted' && typeof p.draft === 'function' && checkProviderPrivacyAllowed(p, privacy).allowed) {
        vizProvider = p;
        break;
      }
    }
    const ac = new AbortController();
    let vizSet = this._vizAborts.get(id);
    if (!vizSet) { vizSet = new Set(); this._vizAborts.set(id, vizSet); }
    vizSet.add(ac);
    try {
      const result = await generateTaskVisualizer({
        dataDir: this.store.dataDir,
        task: this.getTask(id),
        events,
        files,
        provider: vizProvider,
        instruction,
        transparency: this.getTransparencyConfig(),
        outbound: this.outboundOptions(),
        signal: ac.signal,
      });
      if (this.closed || ac.signal.aborted) {
        await deleteTaskVisualizer(this.store.dataDir, id).catch(() => {});
        throw fault('ABORTED', 'Visualizer generation cancelled.');
      }
      if (this.getPrivacy().settings?.ephemeralSession === true) {
        await deleteTaskVisualizer(this.store.dataDir, id).catch(() => {});
        throw Object.assign(new Error('Visualizers cannot be persisted to disk during an Ephemeral (Burn Bag) engagement.'), { code: 'EPHEMERAL_SESSION', status: 403 });
      }
      // Verify task still exists (not purged while drafting)
      try { this.getTask(id); } catch {
        await deleteTaskVisualizer(this.store.dataDir, id).catch(() => {});
        throw fault('TASK_NOT_FOUND', 'Task was deleted while generating visualizer.');
      }
      const token = this._getVisualizerToken(id);
      const tokenizedUrl = `/api/tasks/${encodeURIComponent(id)}/visualizer?token=${token}`;
      const enriched = { ...result, url: tokenizedUrl };
      this._emitStream(id, { type: 'visualizer.ready', url: tokenizedUrl, generatedBy: result.generatedBy, bytes: result.bytes, payload: result.payload });
      return enriched;
    } finally {
      vizSet.delete(ac);
      if (!vizSet.size) this._vizAborts.delete(id);
    }
  }
  async getVisualizerHtml(id) {
    this.getTask(id);
    return readTaskVisualizerHtml(this.store.dataDir, id);
  }
  async getVisualizerTelemetry(id) {
    const task = this.getTask(id);
    const events = this.store.getRecentEvents(id, 120);
    let files = [];
    try {
      const snap = await taskSnapshot(task.workspace);
      files = snap.files || [];
    } catch {}
    const payload = await buildVisualizerPayload(task, events, files);
    const existingHtml = await readTaskVisualizerHtml(this.store.dataDir, id);
    if (existingHtml) {
      payload.visualizerUrl = `/api/tasks/${encodeURIComponent(id)}/visualizer?token=${this._getVisualizerToken(id)}`;
    }
    return payload;
  }
  async runParallelSidecar(id, prompt, attachments = null, { workerId: requestedWorkerId = null } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const parentTask = this.getTask(id);
    let taskSidecars = this._sidecars.get(id);
    if (!taskSidecars) { taskSidecars = new Set(); this._sidecars.set(id, taskSidecars); }
    if (taskSidecars.size >= MAX_SIDECARS_PER_TASK) {
      throw fault('SIDECAR_LIMIT', `Up to ${MAX_SIDECARS_PER_TASK} parallel sidecars can run concurrently per task. Wait for one to finish.`);
    }
    const workerId = requestedWorkerId || `sidecar-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const controller = new AbortController();
    let activeMap = this.activeSubagents.get(id);
    if (!activeMap) { activeMap = new Map(); this.activeSubagents.set(id, activeMap); }
    const initial = {
      workerId,
      callId: workerId,
      kind: 'subagent',
      role: 'sidecar',
      prompt: String(prompt || '').slice(0, 400),
      status: 'thinking',
      providerId: parentTask.providerId || null,
      modelLabel: this.providers.get(parentTask.providerId)?.label || parentTask.providerId || 'Auto',
      tool: '',
      target: '',
      files: [],
      tools: [],
      streamTail: '',
      calls: 0,
      startedAt,
      durationMs: 0,
    };
    activeMap.set(workerId, initial);
    this.store.appendEvent(id, 'subagent.started', { workerId, callId: workerId, role: 'sidecar', prompt: initial.prompt, parallelInterjection: true, startedAt });
    this._emitStream(id, { type: 'subagent.started', worker: initial });
    const safeAppend = (type, data) => {
      if (this.closed) return;
      try { this.getTask(id); this.store.appendEvent(id, type, data); } catch {}
    };
    const entry = { controller, workerId, promise: null };
    taskSidecars.add(entry);
    const runPromise = (async () => {
      try {
        const res = await runSpecialistSubagent({
          runtime: this,
          parentTask: this.getTask(id),
          role: 'explore',
          attachments: Array.isArray(attachments) ? attachments : [],
          prompt: `Parallel side-request from the user while the main agent continues working:\n\n${prompt}${attachments?.length ? `\n\n(${attachments.length} attachment(s) attached)` : ''}`,
          workerId,
          signal: controller.signal,
          onProgress: (prog) => {
            if (this.closed || controller.signal.aborted) return;
            const merged = { ...initial, ...prog, role: 'sidecar', callId: workerId };
            activeMap.set(workerId, merged);
            this._emitStream(id, { type: 'subagent.progress', worker: merged });
          },
        });
        safeAppend('subagent.completed', { workerId, callId: workerId, role: 'sidecar', parallelInterjection: true, ...res });
        if (!this.closed) this._emitStream(id, { type: 'subagent.completed', worker: { ...initial, ...res, role: 'sidecar', status: res?.ok ? 'completed' : 'failed' } });
        return res;
      } catch (err) {
        const errRes = { ok: false, error: { code: err?.code || 'SIDECAR_ERROR', message: err?.message || 'Parallel sidecar failed.' }, durationMs: Date.now() - Date.parse(startedAt) };
        safeAppend('subagent.completed', { workerId, callId: workerId, role: 'sidecar', parallelInterjection: true, ...errRes });
        if (!this.closed) this._emitStream(id, { type: 'subagent.completed', worker: { ...initial, ...errRes, role: 'sidecar', status: 'failed' } });
        return errRes;
      } finally {
        activeMap.delete(workerId);
        if (!activeMap.size) this.activeSubagents.delete(id);
        this._workerSteers.delete(`${id}:${workerId}`);
        taskSidecars.delete(entry);
        if (!taskSidecars.size) this._sidecars.delete(id);
      }
    })();
    entry.promise = runPromise;
    runPromise.catch(() => {});
    return { workerId, promise: runPromise };
  }
  getLearning() { return this.store.getLearning(); }
  resetLearning() { return this.store.resetLearning(); }
  run(id) {
    if (this.closed) return Promise.reject(fault('RUNTIME_CLOSED', 'Runtime is closed.'));
    try { this.crew.assertIdle(id); } catch (cause) { return Promise.reject(cause); }
    if (this.sourceChanges.busy(id)) return Promise.reject(fault('SOURCE_BUSY', 'Source changes are still settling.'));
    if (this.runs.get(id)?.terminal) return Promise.reject(fault('RUN_DRAINING','Close the interactive shell before starting the agent.'));
    if (this.runs.has(id)) return this.runs.get(id).promise;
    if (this.broker.locks.has(id)) return Promise.reject(fault('RUN_DRAINING', 'Workspace work is still settling.'));
    const task = this.getTask(id);
    if (task.status !== 'queued') return Promise.resolve(task);
    const controller = new AbortController();
    const entry = { controller, promise: null };
    this.runs.set(id, entry);
    entry.promise = (async () => {
      let result;
      do {
        result = await this._run(id, controller);
        const canDrainPending = Boolean(
          result.pendingMessages?.length
          && !result.pendingApproval
          && !result.pendingQuestion
          && ['completed', 'waiting_input', 'blocked', 'paused_budget'].includes(result.status)
        );
        const hasQueuedAfterTurn = Boolean(canDrainPending || (turnFinished(result) && result.deferredMessages?.length));
        // A refused message waits for its owner. Do not take it from the queue here.
        if (controller.signal.aborted || !hasQueuedAfterTurn || result.blocker?.code === 'HOOK_BLOCKED') break;
        const snapshot = await taskSnapshot(result.workspace);
        const current = this.getTask(id);
        const canDrainCurrent = Boolean(
          current.pendingMessages?.length
          && !current.pendingApproval
          && !current.pendingQuestion
          && ['completed', 'waiting_input', 'blocked', 'paused_budget'].includes(current.status)
        );
        if (controller.signal.aborted || (!canDrainCurrent && !turnFinished(current))) break;
        const usePending = Boolean(canDrainCurrent);
        const queueField = usePending ? 'pendingMessages' : 'deferredMessages';
        const [message, ...rest] = current[queueField] || [];
        if (!message) break;
        if ((await discoverHooks(current)).UserPromptSubmit.length) {
          // Leave it queued: the next run clears it with the hooks before applying it.
          const requeued = this.store.updateTask(id, live => {
            if (live.epoch !== current.epoch || live.pendingApproval || live.pendingQuestion || active.has(live.status) || !live[queueField]?.some(item => item.id === message.id)) return live;
            return { ...this._ensureLiveProviderTask(live), status: 'queued', blocker: null, completionKind: null,
              ...(usePending ? {} : { pendingMessages: [...(live.pendingMessages || []), message], deferredMessages: live.deferredMessages.filter(item => item.id !== message.id) }) };
          });
          if (requeued.status !== 'queued') break;
          continue;
        }
        const { attachments: msgAttachments, ...msgRest } = message;
        const followup = { ...msgRest, appliedAt: new Date().toISOString(), contractVersion: current.contractVersion + 1 };
        const pendingRoute = this._resolvePendingProviders(current);
        const baseForNext = this._ensureLiveProviderTask(this._withProviderRoute(current, pendingRoute));
        const proposed = {
          ...withFollowups(baseForNext, [...(current.followups || []), followup]),
          [queueField]: rest,
          pendingApproval: null,
          status: 'queued',
          attachments: queuedMedia(current.attachments, msgAttachments),
        };
        const deferredProvider = this.selectedProvider(proposed.providerId, proposed.workspaceKind);
        const buildQueuedContext = candidateTask => this._buildDispatchContext(id, { task: { ...candidateTask, eventSeq: current.eventSeq + 2 }, snapshot, provider: deferredProvider });
        try {
          buildQueuedContext(proposed);
        } catch (ctxErr) {
          if (ctxErr?.code === 'CONTEXT_LIMIT' && !current.fixtureId && typeof this._compactHybrid === 'function') {
            const compacted = await this._compactHybrid(id, current, snapshot, 'followup_context_recovery', { allowSemantic: false, provider: deferredProvider });
            if (compacted?.workingSummary) proposed.workingSummary = compacted.workingSummary;
            buildQueuedContext(proposed);
          } else {
            throw ctxErr;
          }
        }
        if (this.closed || controller.signal.aborted) break;
        const applied = this.store.updateTask(id, live => {
          const canDrainLive = Boolean(
            live.pendingMessages?.length
            && !live.pendingApproval
            && !live.pendingQuestion
            && ['completed', 'waiting_input', 'blocked', 'paused_budget'].includes(live.status)
          );
          if ((usePending ? !canDrainLive : !turnFinished(live)) || live.epoch !== current.epoch) return live;
          const liveQueue = live[queueField] || [];
          const msgIdx = liveQueue.findIndex(m => m?.id === message.id);
          if (msgIdx < 0) return live;
          const nextQueue = [...liveQueue.slice(0, msgIdx), ...liveQueue.slice(msgIdx + 1)];
          return {
            ...proposed,
            [queueField]: nextQueue,
            ...(queueField === 'deferredMessages' ? { pendingMessages: live.pendingMessages || [] } : { deferredMessages: live.deferredMessages || [] }),
          };
        }, 'user.messages.applied', { ids: [message.id], contractVersion: proposed.contractVersion, source: 'owner', ...(pendingRoute ? { providerId: pendingRoute[0], providers: pendingRoute } : {}) });
        if (applied.status !== 'queued') break;
      } while (!controller.signal.aborted);
      this._promotePendingProviders(id);
      const finalTask = this.getTask(id);
      if (finalTask?.status === 'completed') {
        try { this.autoLearnFromTask(id); } catch {}
        try { this._maybeTriggerAutoAdvisor(id); } catch {}
        try { this._maybeAutoTitleTask(id); } catch {}
      }
      return finalTask;
    })().catch(cause => {
      if (this.closed) return null;
      let current;
      try { current = this.getTask(id); } catch { return null; }
      if (active.has(current.status) || (turnFinished(current) && (current.pendingMessages?.length || current.deferredMessages?.length))) {
        let failed;
        // With a full disk this cannot be saved either. Remember it, or the chat would say that it is running for good.
        try { failed = this._failRun(id, cause); } catch { this._rememberFailure(id, cause); return current; }
        return this._promotePendingProviders(id) || failed;
      }
      return this._promotePendingProviders(id) || current;
    }).finally(() => {
      if (this.runs.get(id) === entry) this.runs.delete(id);
      this._liveTurn.delete(id);
      try {
        const settled = this.store.getTask(id), replied = Boolean(settled && turnFinished(settled));
        // Work that was sent to the background goes on after the reply. It ends with Stop, a failed run or a deleted chat.
        this._abortTaskSubagents(id, { keepBackground: replied });
        if (replied) this._tidyFinishedSubagents(id).catch(() => {});
        else if (settled && ['cancelled', 'failed'].includes(settled.status)) {
          this._cleanupTaskSubagents(id).catch(() => {});
          this.broker?.daemons?.stopAllForTask?.(id).catch(() => {});
        }
        if (settled && ['completed', 'cancelled', 'failed'].includes(settled.status)) this.broker?.clearReadImages?.(id);
      } catch {}
      if (this._vizTokens && this._vizTokens.size > 200) {
        const oldest = this._vizTokens.keys().next().value;
        if (oldest !== undefined) this._vizTokens.delete(oldest);
      }
      if (this._lastHyperTuner && this._lastHyperTuner.size > 200) {
        const oldest = this._lastHyperTuner.keys().next().value;
        if (oldest !== undefined) this._lastHyperTuner.delete(oldest);
      }
    });
    return entry.promise;
  }
  _current(id, epoch, signal) { const task = this.getTask(id); return !signal?.aborted && task.epoch === epoch && active.has(task.status) && this.crew.workerCurrent(task); }
  _resolvePendingProviders(task) {
    const raw = Array.isArray(task?.pendingProviders) ? task.pendingProviders : [];
    if (!raw.length) return null;
    const valid = [...new Set(raw)].filter(pid => typeof pid === 'string' && Boolean(this.selectedProvider(pid, task.workspaceKind)));
    return valid.length ? valid : null;
  }
  _withProviderRoute(task, selected, generation) {
    if (!selected) return task.pendingProviders?.length
      ? { ...task, pendingProviders: null, pendingEffort: null } : task;
    const primaryId = selected[0];
    // A queued route may be cancelled, lose a provider or outlive a sampling edit.
    generation ??= sanitizeParametersForProviders(
      selected.map(id => this.selectedProvider(id, task.workspaceKind)), task.generation
    ).generation;
    return {
      ...task, providers: selected, providerId: primaryId, providerIndex: 0, generation,
      routing: { primaryId, cooldowns: {}, primaryReturnUsed: false, contributions: {} },
      effort: primaryId === task.pendingProviders?.[0] ? task.pendingEffort ?? task.effort : task.effort,
      pendingProviders: null, pendingEffort: null,
    };
  }
  _promotePendingProviders(id) {
    const current = this.getTask(id);
    if (!current || !Array.isArray(current.pendingProviders) || !current.pendingProviders.length) return null;
    if (active.has(current.status) || current.status === 'cancelled' || this.broker.locks.has(id)) return null;
    const selected = this._resolvePendingProviders(current);
    const apply = value => this._withProviderRoute(value, selected);
    if (!selected) {
      return this.store.updateTask(id, apply, 'providers.queued', { to: null, cleared: true, reason: 'unavailable' });
    }
    return this.store.updateTask(id, apply, 'providers.updated', { from: current.providers, to: selected, providerId: selected[0], source: 'owner', promotedFromQueue: true });
  }
  _applyPending(id, snapshot) {
    const task = this.getTask(id), messages = task.pendingMessages || [];
    if (!messages.length) return task;
    if (this.getOperations(id).some(operation => !['succeeded', 'failed'].includes(operation.status))) throw fault('OUTCOME_UNKNOWN', 'Reconcile unresolved operations before applying queued instructions.');
    const appliedAt = new Date().toISOString();
    const queuedAttachments = messages.flatMap(m => (Array.isArray(m.attachments) ? m.attachments : [])).slice(-attachmentLimits.images);
    const additions = messages.map((message, index) => {
      const { attachments: _droppedAttachments, ...restMessage } = message;
      return { ...restMessage, appliedAt, contractVersion: (task.contractVersion || 1) + index + 1 };
    });
    const pendingRoute = this._resolvePendingProviders(task);
    const baseTask = this._withProviderRoute(task, pendingRoute);
    const proposed = {
      ...withFollowups(baseTask, [...(task.followups || []), ...additions]),
      pendingMessages: [],
      attachments: queuedMedia(task.attachments, validateAttachments(queuedAttachments)),
    };
    // Preflight the complete new contract before atomically consuming the queue.
    const pendingProvider = this.selectedProvider(proposed.providerId, proposed.workspaceKind);
    this._buildDispatchContext(id, { task: { ...proposed, version: task.version + 2, eventSeq: task.eventSeq + 2 }, snapshot, provider: pendingProvider });
    const updated = this.store.updateTask(id, () => proposed, 'user.messages.applied', { ids: additions.map(message => message.id), contractVersion: proposed.contractVersion, source: 'owner', ...(pendingRoute ? { providerId: pendingRoute[0], providers: pendingRoute } : {}) });
    if (task.crewMember) this._emitStream(task.crewMember.parentId, { type: 'conclave.update', kind: 'crew' });
    return updated;
  }
  // Checks every message the model has not been cleared to see, before it leaves the
  // queue. A refused one stays there, so later messages cannot carry it along.
  async _runPromptHooks(id, epoch, signal) {
    const hooks = await discoverHooks(this.getTask(id));
    if (!hooks.SessionStart.length && !hooks.UserPromptSubmit.length) return null;
    const row = (key, text, queued = false) => ({ key: `${key}:${createHash('sha256').update(String(text)).digest('hex').slice(0, 16)}`, text, queued });
    const accepted = task => [row('objective', task.routing?.originalObjective || task.objective),
      ...(task.followups || []).filter(item => item.source !== 'import').map(item => row(item.id, item.originalMessage || item.message))];
    for (;;) {
      const task = this.getTask(id);
      if (signal.aborted || task.epoch !== epoch) return null;
      if (!task.hookedPrompts) {
        // Hooks added to a chat already under way start with its next message.
        const started = Boolean(task.calls);
        if (!started) {
          const { context } = await runLifecycleHooks('SessionStart', task, '', {}, { signal });
          if (signal.aborted || this.getTask(id).epoch !== epoch) return null;
          if (context) this.store.appendEvent(id, 'hook.context', { hook: 'SessionStart', text: context });
        }
        this.store.updateTask(id, current => { current.hookedPrompts = started ? accepted(current).map(item => item.key) : []; return current; });
        continue;
      }
      const all = [...accepted(task), ...(task.pendingMessages || []).map(item => row(item.id, item.message, true))];
      const next = all.find(item => !task.hookedPrompts.includes(item.key));
      if (!next) return null;
      const result = await runLifecycleHooks('UserPromptSubmit', task, '', {}, { signal, prompt: next.text });
      if (signal.aborted || this.getTask(id).epoch !== epoch) return null;
      if (result.context) this.store.appendEvent(id, 'hook.context', { hook: 'UserPromptSubmit', text: result.context });
      if (result.blocked) {
        const reason = result.reason || 'no reason given';
        this.store.appendEvent(id, 'hook.blocked', { tool: 'UserPromptSubmit', reason, results: result.results });
        return `A hook stopped this message: ${reason} ${next.queued ? 'Edit or remove it from the queue to continue.' : 'Edit it to continue.'}`;
      }
      const live = new Set(all.map(item => item.key));
      this.store.updateTask(id, current => { current.hookedPrompts = [...(current.hookedPrompts || []).filter(key => live.has(key)), next.key]; return current; });
    }
  }
  _status(id, epoch, status, blocker = null) {
    if (this.getTask(id).epoch !== epoch) return this.getTask(id);
    return this.store.updateTask(id, task => {
      task.status = status;
      task.blocker = blocker;
      task.todos = reconcileTodosForStatus(task.todos, status, blocker?.code || null);
      return task;
    }, 'task.status', current => ({
      status,
      blocker,
      ...(blocker?.code ? { code: blocker.code } : {}),
      ...(blocker?.message ? { reason: blocker.message } : {}),
      ...(['paused', 'paused_budget', 'blocked', 'waiting_input'].includes(status)
        ? { calls: current.calls, maxCalls: current.policy?.maxCalls ?? null }
        : {}),
    }));
  }
  async _waitForRetry(id, epoch, signal) {
    while (this._current(id, epoch, signal)) {
      const task = this.getTask(id);
      const catalog = Boolean(task.answerRace) || isCatalogModel(task.providerId);
      const key = catalog ? catalogWaitKey : providerIdentity(task.providerId, this.providers.get(task.providerId));
      const pending = task.routing?.pendingRetry;
      const matches = pending?.providerKey === key && pending.contractVersion === (task.contractVersion || 1);
      // Owner messages supersede local backoff, but never a provider's Retry-After.
      const until = Math.max(task.providerNotBefore?.[key] || 0, matches && !task.pendingMessages?.length ? pending.retryAt : 0);
      const remaining = until - Date.now();
      if (remaining <= 0) return true;
      if (catalog) {
        const autoShortRetry = ['VENICE_RATE_LIMIT', 'PROVIDER_TIMEOUT', 'STREAM_IDLE_TIMEOUT', 'PROVIDER_FAILURE', 'PROVIDER_ERROR', 'provider_incomplete', 'UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT', 'rate_limit', 'provider_unavailable', 'tool_protocol', 'TOOL_TIMEOUT', 'ABORT_ERR'].includes(pending?.reason) && matches && remaining <= 15000 && task.policy?.autoContinue !== false && !task.pendingMessages?.length;
        if (!autoShortRetry) {
          this._status(id, epoch, 'waiting_input', { code: 'VENICE_RETRY_AFTER', retryAt: until, message: 'Venice asked this chat to wait before sending another request.' });
          return false;
        }
      }
      if (remaining > 60000) {
        this._status(id, epoch, 'waiting_input', { code: 'RETRY_AFTER_LIMIT', message: 'Provider requested a longer wait. Resume after the recorded time or choose another provider.', retryAt: until });
        return false;
      }
      if (task.status !== 'recovering') this._status(id, epoch, 'recovering');
      try { await delay(Math.min(remaining, 250), undefined, { signal }); }
      catch (cause) { if (signal.aborted) return false; throw cause; }
    }
    return false;
  }
  async _turn(provider, context, parentSignal, timeoutMs, profile, onDelta, taskId = null) {
    assertClipSupport(context.task?.attachments, provider, context.task?.answerRace);
    const child = new AbortController();
    let timer;
    let rejectAbort;
    const stopped = new Promise((_, reject) => { rejectAbort = reject; });
    const abort = () => { child.abort(parentSignal.reason); rejectAbort(fault('ABORTED', 'Provider request cancelled.')); };
    parentSignal.addEventListener('abort', abort, { once: true });
    if (parentSignal.aborted) abort();
    const abortFn = taskId ? () => {
      child.abort('steer_preempt');
      rejectAbort(fault('STEER_PREEMPTED', 'Preempted by new owner steer instruction.'));
    } : null;
    if (taskId && abortFn) {
      this._activeTurnAbort.set(taskId, abortFn);
    }
    const { privacy, policySignal, onOutbound, extraSecrets } = this.outboundOptions();
    const getPrivacy = () => this.getPrivacy().settings;
    const getPermissionRules = () => {
      if (taskId) {
        try { return this._effectivePermissionRules(this.getTask(taskId)); } catch {}
      }
      return this._effectivePermissionRules(context?.task);
    };
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = fault('PROVIDER_TIMEOUT', `Provider exceeded ${timeoutMs} ms.`);
        err.retryable = true;
        reject(err);
        child.abort(err);
      }, timeoutMs);
    });
    const safeOnDelta = onDelta ? (delta => { if (!child.signal.aborted) onDelta(delta); }) : undefined;
    const turnPromise = Promise.resolve().then(() => provider.turn(context, { signal: child.signal, policySignal, turnTimeoutMs: timeoutMs, privacy, getPrivacy, getPermissionRules, onOutbound, extraSecrets, ...(profile ? { requestProfile: profile } : {}), ...(safeOnDelta ? { onDelta: safeOnDelta } : {}) }));
    turnPromise.catch(() => {});
    try { return await Promise.race([turnPromise, stopped, timeout]); }
    finally {
      if (taskId && this._activeTurnAbort.get(taskId) === abortFn) this._activeTurnAbort.delete(taskId);
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', abort);
    }
  }
  // An explicit owner action. The runner enforces the same filesystem and
  // network grants as agent commands. Never feed shell output into chat.
  ownerTerminalInput(id, {sessionId, op, line}) {
    const run = this.runs.get(id);
    const terminal = run?.terminal;
    if (!terminal || terminal.id !== sessionId || run.controller.signal.aborted)
      throw fault('TERMINAL_CLOSED', 'Shell closed.');
    if (op === 'poll') return {ready:!!terminal.input, output:terminal.output};
    if (!terminal.input) throw fault('TERMINAL_BUSY', 'Starting shell.');
    if (op === 'interrupt') terminal.input(null);
    else {
      if (op !== 'input' || typeof line !== 'string' || line.length > 16000 || /[\r\n\0]/.test(line))
        throw fault('INVALID_TOOL','Enter one line at a time.');
      const current = this.getTask(id);
      this._assertOwnerShell(current, ownerShellCommand);
      if (line.trim()) this._assertOwnerShell(current, line);
      terminal.input(line);
    }
    return {ok:true};
  }
  async runOwnerCommand(id, { command, expectedEpoch, expectedSnapshotHash, sessionId = null }, disconnected) {
    const task = this._assertOwnerSettingsIdle(id);
    if (sessionId !== null && (task.workspaceMode !== 'copy' || typeof sessionId !== 'string' || !/^[a-f0-9-]{36}$/.test(sessionId)))
      throw fault('CHECKS_DENIED','Open a project copy first.');
    const terminal = sessionId === null ? null : {id:sessionId,output:'',input:null};
    if (terminal) command = ownerShellCommand;
    if (typeof command !== 'string' || !command.trim() || task.pendingApproval || task.pendingQuestion ||
        task.autopilot?.active || task.crewMember || task.pendingMessages?.length || task.deferredMessages?.length ||
        task.epoch !== expectedEpoch || !expectedSnapshotHash ||
        task.workspaceKind === 'conversation') throw fault('TASK_ACTIVE', 'Open an idle project and review its current state.');
    this._assertOwnerShell(task, command);
    const { privacy, policySignal } = this.outboundOptions();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, policySignal, disconnected].filter(Boolean));
    const entry = { controller, promise: null, terminal };
    this.runs.set(id, entry);
    entry.promise = this.snapshotTask(id).then(async before => {
      if (signal.aborted || this.closed || task.version !== this.getTask(id).version || before.snapshotHash !== expectedSnapshotHash)
        throw fault('CHECKS_STALE', 'Workspace changed. Refresh before running this command.');
      this._assertOwnerShell(task, command);
      this.store.updateTask(id, current => { current.verification = null; return current; }, 'owner.command.started', {});
      try {
        if (terminal) {
          const result = await runOwnerShell(task, {privacy,signal,onOutput:(_stream,text) => {
            // Bash prints these because there is no real terminal behind it. They are harmless.
            terminal.output = (terminal.output + text).replace(/^bash: (?:cannot set terminal process group|no job control in this shell|warning: setlocale).*\n/gm, '').slice(-64000);
          }}, terminal);
          return {exitCode:result.exitCode, timedOut:result.timedOut, truncated:result.truncated, output:terminal.output};
        }
        const {stdout, stderr, exitCode, timedOut, cancelled, truncated} = await runCommand(task, {command}, {
          privacy, signal, authenticateGh:false,
        });
        return {stdout, stderr, exitCode, timedOut, cancelled, truncated};
      } finally {
        // A completed task may be inspected without reopening it. If the
        // command changed the accepted files, require a fresh owner review.
        const after = !this.closed && task.status === 'completed'
          ? await this.snapshotTask(id).catch(() => null) : null;
        if (!this.closed && task.status === 'completed' && after?.snapshotHash !== before.snapshotHash) {
          this.store.updateTask(id, current => {
            if (current.status !== 'completed') return current;
            current.status = 'waiting_input';
            current.blocker = { code: 'UNREGISTERED_ACCEPTANCE', message: 'Review the workspace after the terminal command.' };
            current.completionKind = null;
            delete current.completedAt;
            delete current.acceptedSnapshotHash;
            return current;
          }, 'owner.command.finished', { reviewRequired: true });
        } else if (!this.closed) this.store.appendEvent(id, 'owner.command.finished', {});
      }
    }).finally(() => { if (this.runs.get(id) === entry) this.runs.delete(id); });
    return entry.promise;
  }
  _assertOwnerShell(task, command) {
    if (!task.execution?.enabled || task.planMode || task.workspaceMode === 'live_ro')
      throw fault('CHECKS_DENIED', 'Shell unavailable. Review shell access and workspace permissions.');
    const args = { command };
    const rules = [...this._effectivePermissionRules(task), ...HARD_DENY_SHELL_RULES];
    // The owner confirmed this exact command once. Never override a deny or persist a grant.
    if (['ask','auto'].includes(evaluatePermission(rules, 'process.run', args).action))
      rules.push({ tool: 'process.run', action:'allow', argsHash:sha256(stableJson(args)) });
    if (evaluatePermission(rules, 'process.run', args).action !== 'allow')
      throw fault('CHECKS_DENIED', 'A saved command is blocked by your permissions.');
  }
  _assertSavedCheckPermissions(task) {
    const rules = this._effectivePermissionRules(task);
    if (evaluatePermission(rules, 'check.run', {}).action !== 'allow') throw fault('CHECKS_DENIED', 'Check access is disabled.');
    for (const check of task.checks) {
      if (isArtifactCheck(check)) continue;
      this._assertOwnerShell(task, check.command);
    }
  }
  async runSavedChecks(id, { expectedEpoch, expectedSnapshotHash, commands } = {}) {
    if (this.runs.get(id)?.savedChecks) throw fault('TASK_ACTIVE', 'A check request is already in progress.');
    const task = this._assertOwnerSettingsIdle(id);
    if (task.status !== 'waiting_input' || task.blocker?.code !== 'UNREGISTERED_ACCEPTANCE'
        || task.pendingApproval || task.pendingQuestion || task.pendingMessages?.length || task.deferredMessages?.length
        || task.autopilot?.active || task.crewMember || task.epoch !== expectedEpoch
        || !task.checks?.length || task.checksContractVersion !== (task.contractVersion || 1)
        || !expectedSnapshotHash || JSON.stringify(commands) !== JSON.stringify(task.checks.map(c => c.command))) {
      throw fault('CHECKS_STALE', 'Review the current files and saved checks before running them.');
    }
    // Reserve the run across the async snapshot, without committing a check request.
    const controller = new AbortController();
    const entry = { controller, promise: null, savedChecks: true };
    this.runs.set(id, entry);
    let epoch;
    entry.promise = this.snapshotTask(id).then(before => {
      if (before.snapshotHash !== expectedSnapshotHash || controller.signal.aborted
          || this.closed || this.getTask(id).version !== task.version) {
        throw fault('CHECKS_STALE', 'Files or task changed since review. Review them again before running checks.');
      }
      this._assertSavedCheckPermissions(task);
      epoch = this.store.updateTask(id, current => {
        current.epoch += 1;
        return current;
      }, 'checks.requested', { source: 'owner' }).epoch;
      return this._verify(id, epoch, controller.signal, before);
    }).finally(() => {
      if (this.runs.get(id) === entry) this.runs.delete(id);
      if (epoch === undefined || !this._current(id, epoch, controller.signal)) return;
      if (this.getOperations(id).some(op => !['succeeded', 'failed'].includes(op.status))) {
        this._status(id, epoch, 'blocked', { code: 'OUTCOME_UNKNOWN', message: 'Review interrupted checks before continuing.' });
      } else {
        this._status(id, epoch, 'waiting_input', { ...task.blocker, message: 'Review the check results and current files before accepting.' });
      }
    }).then(() => this.getTask(id));
    return entry.promise;
  }
  async _verify(id, epoch, signal, before = undefined) {
    this._status(id, epoch, 'verifying');
    this.store.updateTask(id, task => { task.verification = null; return task; });
    before ??= await this.snapshotTask(id);
    if (!this._current(id, epoch, signal) || this.getTask(id).pendingMessages?.length) return { status: 'unknown', snapshotHash: before.snapshotHash, checks: [] };
    const verificationContractVersion = this.getTask(id).contractVersion || 1;
    let result;
    try {
      const task = this.getTask(id);
      // Owner commands may mutate files. Use the same durable dispatch journal
      // as explicit check.run calls so a crash or uncertain drainage cannot replay.
      if (task.checks?.length && task.checksContractVersion === (task.contractVersion || 1)) {
        result = await this.broker.execute(id, { id: `controller-verify-${epoch}-${task.calls}`, name: 'check.run', args: {} }, { epoch, signal });
        if (result?.ok === false) result = { status: 'unknown', code: result.error?.code, snapshotHash: before.snapshotHash, checks: [{ name: 'Owner commands', status: 'unknown', detail: result.error?.message || 'Command verification failed.' }] };
      } else result = this.evaluator ? await evaluateBounded(this.evaluator, task, { signal }) : { status: 'unknown', snapshotHash: before.snapshotHash, checks: [{ name: 'acceptance', status: 'unknown', detail: 'No independent evaluator configured.' }] };
    } catch (cause) { result = { status: 'unknown', code: cause.code, snapshotHash: before.snapshotHash, checks: [{ name: 'evaluator', status: 'unknown', detail: cause.message }] }; }
    if (result.detachedObserved || result.outcomeUncertain || result.drainUncertain || result.checks?.some(check => check.detachedObserved || check.outcomeUncertain || check.drainUncertain)) result = { ...result, status: 'unknown', code: 'EXECUTION_OUTCOME_UNKNOWN' };
    const after = await taskSnapshot(this.getTask(id).workspace);
    result = bindVerification(result, before, after);
    const currentTask = this.getTask(id);
    result = { ...result, contractVersion: verificationContractVersion };
    if (result.status === 'unknown' && !result.code && (!currentTask.fixtureId || currentTask.followups?.length) && currentTask.acceptance?.mode === 'owner') result = { ...result, code: 'UNREGISTERED_ACCEPTANCE' };
    if (this._current(id, epoch, signal)) {
      this.store.updateTask(id, task => {
        task.verification = result;
        task.completionLedger = computeCompletionLedger(task, [], this.getOperations(id), { snapshot: after });
        return task;
      }, 'evaluation.completed', result);
      if (result.status === 'pass') this._recordHyperTunerSignal(id, 'verification_pass');
      else if (result.status === 'fail') this._recordHyperTunerSignal(id, 'verification_fail');
    }
    return result;
  }
  _lastProgressSummary(id) {
    try {
      const recent = this.getRecentEvents(id, 25);
      for (let i = recent.length - 1; i >= 0; i--) {
        const ev = recent[i];
        if (ev?.type === 'tool.completed' && ev.data?.status !== 'failed' && ev.data?.ok !== false) {
          const name = ev.data.name || 'tool';
          const target = ev.data.result?.path || ev.data.args?.path || ev.data.args?.command || '';
          const shortTarget = target ? ` ${String(target).trim().slice(0, 60)}` : '';
          return `${name}${shortTarget}`;
        }
        if (ev?.type === 'evaluation.completed') {
          return ev.data?.status === 'pass' ? 'verification checks passed' : 'verification checks ran';
        }
      }
    } catch {}
    return 'no completed tool steps yet';
  }
  _requiredTools(task) { return taskTools(task).filter(tool => task.execution?.enabled || !['process.run', 'process.start', 'process.logs', 'process.stop'].includes(tool.name)).map(tool => tool.name); }
  _progress(id, epoch, providerId, snapshotHash) {
    if (!this._current(id, epoch)) return;
    let task = this.store.updateTask(id, current => {
      current.routing ||= { primaryId: current.providers[0], cooldowns: {}, primaryReturnUsed: false, contributions: {} };
      current.routing.contributions ||= {};
      const key = providerIdentity(providerId, this.providers.get(providerId));
      if (current.routing.contributions[providerId]?.providerKey !== key) current.routing.contributions[providerId] = { categories: [], providerKey: key };
      const contribution = current.routing.contributions[providerId];
      const category = current.routing.excursion?.providerId === providerId ? current.routing.excursion.category : 'completion';
      if (!contribution.categories.includes(category)) contribution.categories.push(category);
      contribution.snapshotHash = snapshotHash;
      return current;
    });
    const routing = task.routing, primary = routing.primaryId || task.providers[0];
    // Sticky refusal/stall/fast-timeout failover: once we switched away from a declining, stalled, or fast-mode timed-out model and the new model is making progress, stick with it!
    const refusalExcursion = ['content_restriction', 'refusal', 'stalled'].includes(routing.excursion?.category)
      || (routing.excursion?.reason === 'PROVIDER_TIMEOUT' && String(task.effort || '').toLowerCase() === 'fast')
      || (Array.isArray(routing.declinedProviders) && routing.declinedProviders.includes(primary));
    if (task.policy.stickyOnRefusal !== false && refusalExcursion) return;
    if (task.policy.mode !== 'adaptive' || task.policy.returnToPrimary === false || routing.primaryReturnUsed || providerId === primary || routing.excursion?.providerId !== providerId) return;
    if (candidateEligibility(this.providers.get(primary), this._requiredTools(task))) return;
    if ((task.providerNotBefore?.[providerIdentity(primary, this.providers.get(primary))] || 0) > Date.now()) return;
    if (this.getOperations(id).some(operation => !['succeeded', 'failed'].includes(operation.status))) return;
    const wasEscalated = Boolean(routing.excursion?.escalated);
    const fromTier = providerTier(this.providers.get(providerId));
    const toTier = providerTier(this.providers.get(primary));
    const effectiveTimeoutMs = effectiveTurnTimeoutMs(task);
    const lastProgress = this._lastProgressSummary(id);
    task = this.store.updateTask(id, current => {
      current.providerId = primary; current.providerIndex = current.providers.indexOf(primary);
      current.routing.primaryReturnUsed = true;
      current.routing.cooldowns ||= {}; delete current.routing.cooldowns[primary];
      current.routing.lastCheckpointHash = snapshotHash;
      current.routing.excursion = null;
      current.strategy = 'continue'; current.stallSignature = null; current.stallTurns = 0;
      return current;
    }, 'model.switched', {
      from: providerId,
      to: primary,
      reason: 'RETURN_TO_PRIMARY',
      reasonDetail: 'Fallback batch modified workspace and settled; returning to primary route (1/1).',
      effectiveTimeoutMs,
      lastProgress,
      checkpointHash: snapshotHash,
      ...(wasEscalated ? { deescalated: true, fromTier, toTier } : {}),
      note: 'Successful fallback batch changed the workspace; all dispatched operations are settled. Automatic return is limited to once per task contract.',
    });
    return task;
  }
  async _onTimerFire(taskId, payload) {
    if (this.closed) return;
    let task;
    try { task = this.getTask(taskId); } catch { return; }
    if (!task || task.status === 'cancelled' || task.status === 'paused' || task.pendingApproval || task.pendingQuestion) return;
    const tag = payload.earlyWake
      ? `[Scheduled Wakeup · ${payload.label} (early wake)]`
      : payload.mode === 'interval'
        ? `[Scheduled Wakeup · ${payload.label} · ${payload.iteration}/${payload.maxIterations}]`
        : `[Scheduled Wakeup · ${payload.label}]`;
    const wakeupText = `${tag}\n${payload.prompt}${payload.eventSummary ? `\n\nTrigger event: ${payload.eventSummary}` : ''}`;
    const msgId = `timer_${payload.timerId}_${payload.iteration}`;
    try {
      const res = await this.submitMessage(taskId, wakeupText, msgId, 'queue');
      this._emitStream(taskId, { type: 'timer.fired', ...payload });
      if (res?.start) this.run(taskId).catch(() => {});
    } catch {
      // Task may have been cancelled or purged concurrently.
    }
  }
  pause(id) {
    // Crew pause fences each worker. Keep the parent's contract epoch stable so
    // resuming the same crew can continue its original budget and deadline.
    this._turnPreempted.delete(id);
    this.timers?.clearTask(id, 'Task paused');
    this._abortTaskSidecars(id);
    this._abortTaskSubagents(id);
    if (this.crew.busy(id)) { this.crew.pause(id); return this.getTask(id); }
    const task = this.getTask(id);
    if (terminal.has(task.status)) {
      this.broker?.daemons?.stopAllForTask?.(id).catch(() => {});
      this.runs.get(id)?.controller.abort();
      return task;
    }
    const changed = this.store.updateTask(id, current => { current.status = 'paused'; current.epoch += 1; current.todos = reconcileTodosForStatus(current.todos, 'paused'); return current; }, 'task.status', { status: 'paused' });
    this.broker?.daemons?.stopAllForTask?.(id).catch(() => {});
    try { this.broker?.browser?.setTakeover?.(id, false); } catch {}
    this.runs.get(id)?.controller.abort(); return changed;
  }
  cancel(id) {
    this.broker.projectConnections?.revoke(id);
    this._turnPreempted.delete(id);
    this.timers?.clearTask(id, 'Task cancelled');
    this._abortTaskSidecars(id);
    this._abortTaskSubagents(id);
    this.crew.cancel(id);
    this.broker?.daemons?.stopAllForTask?.(id).catch(() => {});
    this.broker?.clearReadImages?.(id);
    const task = this.getTask(id);
    // Cleanly tear down any persistent ACP sessions and browser session tied to this task.
    for (const p of new Set(this.providers.values())) {
      try { p?.dropTaskSession?.(id)?.catch?.(() => {}); } catch {}
    }
    try { this.broker?.browser?.closeSession?.(id, { resetPreferences: true })?.catch?.(() => {}); } catch {}
    if (terminal.has(task.status)) {
      this.runs.get(id)?.controller.abort();
      this._cleanupTaskSubagents(id).catch(() => {});
      return task;
    }
    const changed = this.store.updateTask(id, current => {
      current.status = 'cancelled';
      current.epoch += 1;
      current.pendingApproval = null;
      current.pendingQuestion = null;
      current.approvedOnceCall = null;
      current.todos = reconcileTodosForStatus(current.todos, 'cancelled');
      return current;
    }, 'task.status', { status: 'cancelled' });
    this.runs.get(id)?.controller.abort();
    this._cleanupTaskSubagents(id).catch(() => {});
    return changed;
  }
  _failRun(id, cause) {
    return this.store.updateTask(id, value => { value.status = 'failed'; value.blocker = { code: cause.code || 'RUNTIME_ERROR', message: cause.message }; return value; }, 'task.status', { status: 'failed', error: cause.message });
  }
  _rememberFailure(id, cause) {
    this._unsavedFailures ||= new Map();
    this._unsavedFailures.set(id, cause);
    this._unsavedTimer ||= setInterval(() => {
      for (const taskId of this.closed ? [] : [...this._unsavedFailures.keys()]) try { this._settleUnsavedFailure(taskId); } catch { /* Still no space: try again later. */ }
      if (!this.closed && this._unsavedFailures.size) return;
      clearInterval(this._unsavedTimer); this._unsavedTimer = null;
    }, 1000);
    this._unsavedTimer.unref?.();
  }
  _settleUnsavedFailure(id) {
    const cause = this._unsavedFailures?.get(id);
    if (!cause) return;
    if (!this.runs.has(id) && active.has(this.getTask(id).status)) this._failRun(id, cause);
    this._unsavedFailures.delete(id);
  }
  resume(id, options = {}) {
    this.crew.assertIdle(id);
    this._settleUnsavedFailure(id);
    const task = this.getTask(id);
    const hasQueued = Boolean(task.pendingMessages?.length || task.deferredMessages?.length);
    if (task.status === 'cancelled' || (terminal.has(task.status) && !hasQueued) || active.has(task.status) || task.status === 'queued') return task;
    if (this.runs.has(id) || this.broker.locks.has(id)) throw fault('RUN_DRAINING', 'Workspace work is still settling; retry resume shortly.');
    const explicitBudgetIncrease = Boolean(options?.increaseBudget === true || (Number.isInteger(options?.maxCalls) && options.maxCalls > (task.policy?.maxCalls || 0)));
    this._promotePendingProviders(id);
    return this.store.updateTask(id, current => {
      const ensured = this._ensureLiveProviderTask(current);
      const curMax = Number(current.policy?.maxCalls || defaultPolicy.maxCalls);
      let nextPolicy = ensured.policy;
      if ((current.status === 'paused_budget' || explicitBudgetIncrease) && current.calls >= curMax) {
        if (explicitBudgetIncrease) {
          const customCap = Number.isInteger(options?.maxCalls);
          const requestedMax = customCap
            ? Math.min(100000, Math.max(curMax, options.maxCalls))
            : Math.min(100000, Math.max(curMax, current.calls + 3000));
          // Clicking Continue (+3000) clears a stale explicitMaxCalls lock so future turns auto-extend cleanly.
          nextPolicy = { ...(current.policy || defaultPolicy), maxCalls: requestedMax, explicitMaxCalls: customCap };
        } else if (!current.fixtureId && !current.policy?.explicitMaxCalls) {
          nextPolicy = { ...(current.policy || defaultPolicy), maxCalls: Math.min(100000, Math.max(curMax, current.calls + 3000)) };
        }
      }
      const promoteDeferred = turnFinished(current) && !ensured.pendingMessages?.length && ensured.deferredMessages?.length;
      const queuePatch = promoteDeferred
        ? { pendingMessages: [ensured.deferredMessages[0]], deferredMessages: ensured.deferredMessages.slice(1) }
        : {};
      const resetProgress = current.status === 'blocked' || current.blocker?.code === 'NO_PROGRESS';
      return {
        ...ensured,
        ...queuePatch,
        ...(resetProgress ? { recoveries: 0, totalRecoveries: (ensured.totalRecoveries || 0) + (ensured.recoveries || 0), progressState: null, stallSignature: null, stallTurns: 0, noWriteTurns: 0, repeatedReadTurns: 0 } : {}),
        policy: nextPolicy,
        status: 'queued',
        blocker: null,
        pendingApproval: null,
        completionKind: current.status === 'completed' ? null : ensured.completionKind,
      };
    }, 'task.status', { status: 'queued' });
  }
  updatePolicy(id, patch) {
    this.crew.assertIdle(id);
    const task = this.getTask(id);
    const policy = normalizePolicy(patch, task.policy);
    return this.store.updateTask(id, current => { current.policy = policy; return current; }, 'policy.updated', { policy });
  }
  _assertOwnerSettingsIdle(id) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    this.crew.assertIdle(id);
    if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    const task = this.getTask(id);
    if (active.has(task.status)) throw fault('TASK_ACTIVE', 'Pause the task before changing owner settings.');
    if (this.runs.has(id) || this.broker.locks.has(id)) throw fault('RUN_DRAINING', 'Previous work is still settling.');
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled task settings cannot change.');
    this._settleHarmlessOperations(id);
    if (this.getOperations(id).some(operation => !['succeeded', 'failed'].includes(operation.status))) throw fault('OUTCOME_UNKNOWN', 'Reconcile unresolved operations before changing permissions or checks.');
    return task;
  }
  /** A background job keeps the folders and network it started with. When the chat has less now, stop its jobs. */
  _stopJobsIfNarrowed(before, after) {
    const had = before?.execution || {}, has = after?.execution || {};
    const lost = ['enabled', 'network', 'fullAccess', 'sshAgent', 'githubAccess', 'projectApi'].some(key => had[key] && !has[key])
      || (had.network && has.network && JSON.stringify(had.networkHosts || null) !== JSON.stringify(has.networkHosts || null))
      || (before?.extraDirectories || []).some(grant => !(after?.extraDirectories || []).some(now => now.path === grant.path && (now.access === 'rw' || now.access === grant.access)));
    if (lost) this.broker.daemons?.stopAllForTask?.(before.id).catch(() => {});
    return after;
  }
  updateExecution(id, patch) {
    const task = this._assertOwnerSettingsIdle(id), execution = normalizeExecution(patch, task.execution);
    if (task.execution?.fullAccess && !execution.fullAccess) {
      execution.network = false;
      delete execution.sshAgent;
      delete execution.githubAccess;
      delete execution.projectApi;
    }
    if (execution.fullAccess && accessStance(this._effectivePermissionRules(task)) === 'ask') throw fault('ACCESS_NEEDS_MODE', 'Full access needs Overseer or YOLO mode.');
    if (!execution.enabled || !execution.network || !execution.projectApi) this.broker.projectConnections?.revoke(id);
    this._autoPermissionCache?.delete(id);
    return this._stopJobsIfNarrowed(task, this.store.updateTask(id, current => {
      if (!execution.fullAccess) current.extraDirectories = (current.extraDirectories || []).filter(grant => !grant?.automatic);
      current.execution = execution; current.executionSource = 'session'; current.epoch += 1; current.verification = null;
      if (current.status === 'completed') { current.status = 'paused'; current.completionKind = null; delete current.completedAt; delete current.acceptedSnapshotHash; }
      return current;
    }, 'execution.updated', { execution, source: 'owner' }));
  }
  getSavedDirectories() {
    return normalizeSavedDirectories(this.store.getLocalState('savedWorkspaceDirectories', []));
  }
  async addSavedDirectory(input = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const record = await createSavedDirectoryRecord(input);
    const list = this.getSavedDirectories();
    const existingIdx = list.findIndex(item => item.path === record.path);
    if (existingIdx >= 0) {
      const updated = { ...list[existingIdx], label: record.label, maxAccess: record.maxAccess, identity: record.identity };
      list[existingIdx] = updated;
      this.store.setLocalState('savedWorkspaceDirectories', list);
      return { directory: updated, directories: list };
    }
    const next = [...list, record];
    this.store.setLocalState('savedWorkspaceDirectories', next);
    return { directory: record, directories: next };
  }
  updateSavedDirectory(dirId, patch = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const list = this.getSavedDirectories();
    const idx = list.findIndex(item => item.id === dirId);
    if (idx < 0) throw fault('DIRECTORY_NOT_FOUND', `Unknown saved directory "${dirId}".`);
    const nextMax = patch.maxAccess !== undefined ? patch.maxAccess : list[idx].maxAccess;
    if (!DIR_ACCESS_LEVELS.includes(nextMax)) {
      throw fault('INVALID_ACCESS_LEVEL', 'maxAccess must be "ro" or "rw".');
    }
    const nextLabel = typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim().slice(0, 80) : list[idx].label;
    list[idx] = { ...list[idx], maxAccess: nextMax, label: nextLabel };
    this.store.setLocalState('savedWorkspaceDirectories', list);
    return { directory: list[idx], directories: list };
  }
  removeSavedDirectory(dirId) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const list = this.getSavedDirectories();
    const next = list.filter(item => item.id !== dirId);
    if (next.length === list.length) throw fault('DIRECTORY_NOT_FOUND', `Unknown saved directory "${dirId}".`);
    this.store.setLocalState('savedWorkspaceDirectories', next);
    return { removed: dirId, directories: next };
  }
  async grantExtraDirectory(id, input = {}) {
    const task = this._assertOwnerSettingsIdle(id);
    const savedList = this.getSavedDirectories();
    const savedEntry = input.savedId ? savedList.find(s => s.id === input.savedId) || null : null;
    if (input.savedId && !savedEntry) {
      throw Object.assign(new Error(`Unknown saved directory "${input.savedId}".`), { code: 'EXTRA_DIR_UNAVAILABLE', boundaryCategory: 'workspace_scope' });
    }
    const existingGrants = Array.isArray(task.extraDirectories) ? task.extraDirectories : [];
    const grant = await createSessionDirectoryGrant({
      dirPath: savedEntry ? savedEntry.path : input.path,
      access: input.access ?? 'ro',
      alias: input.alias || null,
      savedEntry,
      primaryRoot: task.workspace,
      existingGrants,
    });
    const updatedTask = this.store.updateTask(
      id,
      current => {
        const list = Array.isArray(current.extraDirectories) ? [...current.extraDirectories] : [];
        list.push(grant);
        current.extraDirectories = list;
        current.epoch += 1;
        return current;
      },
      'workspace.grant_added',
      { id: grant.id, alias: grant.alias, path: grant.path, access: grant.access, savedId: grant.savedId, source: 'owner' }
    );
    return { task: updatedTask, grant };
  }
  revokeExtraDirectory(id, grantIdOrAlias) {
    const task = this._assertOwnerSettingsIdle(id);
    const existing = Array.isArray(task.extraDirectories) ? task.extraDirectories : [];
    const target = existing.find(g => g && (g.id === grantIdOrAlias || g.alias === grantIdOrAlias));
    if (!target) {
      throw Object.assign(new Error(`No active extra directory grant matching "${grantIdOrAlias}".`), { code: 'EXTRA_DIR_REVOKED', boundaryCategory: 'workspace_scope' });
    }
    const updatedTask = this.store.updateTask(
      id,
      current => {
        current.extraDirectories = (Array.isArray(current.extraDirectories) ? current.extraDirectories : []).filter(g => g && g.id !== target.id);
        current.epoch += 1;
        return current;
      },
      'workspace.grant_revoked',
      { id: target.id, alias: target.alias, path: target.path, access: target.access, source: 'owner' }
    );
    this._stopJobsIfNarrowed(task, updatedTask);
    return { task: updatedTask, revoked: target };
  }
  getTaskBoundary(id) {
    const task = this.getTask(id);
    return computeEffectiveBoundary(task, {
      globalPermissions: this.getGlobalPermissions(),
      privacy: this.getPrivacy(),
      executionAvailable: isSandboxSupportedPlatform(),
    });
  }
  updateChecks(id, checks) {
    this._assertOwnerSettingsIdle(id); checks = normalizeChecks(checks);
    return this.store.updateTask(id, current => {
      if (current.routing) delete current.routing.artifactRepair;
      if (current.lastIncident?.code === 'ARTIFACT_MISMATCH') current.lastIncident = null;
      current.checks = checks; current.checksContractVersion = current.contractVersion || 1; current.epoch += 1; current.verification = null;
      if (current.status === 'completed') { current.status = 'paused'; current.completionKind = null; delete current.completedAt; delete current.acceptedSnapshotHash; }
      return current;
    }, 'checks.updated', { checks, source: 'owner' });
  }
  updatePersona(id, persona) {
    this._assertOwnerSettingsIdle(id); persona = normalizePersona(persona);
    return this.store.updateTask(id, current => { current.persona = persona; return current; }, 'persona.updated', { persona, source: 'owner' });
  }
}

attachRuntimeMixin(Runtime, RuntimeSubagentsConclaveMixin);
attachRuntimeMixin(Runtime, RuntimeRecoveryMixin);
attachRuntimeMixin(Runtime, RuntimeOverseerOpsMixin);
attachRuntimeMixin(Runtime, RuntimeLifecycleMixin);
attachRuntimeMixin(Runtime, RuntimeTurnsMixin);
