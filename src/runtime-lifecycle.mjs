import { chargeTask } from './spend.mjs';
import { editorChatAtRest } from './store.mjs';
import { discoverHooks, runLifecycleHooks } from './hooks.mjs';
import { toolSucceeded } from './tool-outcome.mjs';
/* Extracted Runtime domain module: RuntimeLifecycleMixin */
import { validateAnswerRace } from './answer-race.mjs';
import { generateWittyChatTitle } from './title-gen.mjs';
import { activeHistory, modelParameters, parametersFor, sanitizeParametersForProviders } from './conversation-controls.mjs';
import { isCatalogModel } from './venice-catalog.mjs';
import { randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { promises as fs } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { READ_ONLY_SCHEDULE_RULES, validateScheduleInput, renderLaunchdPlist } from './cron.mjs';
import { createConversationTask, createImportedTask } from './workspaces.mjs';
import { fileURLToPath } from 'node:url';
import { sha256, stableJson } from './broker.mjs';
import { routeUltraPlinian } from './ultra-router.mjs';
import { replyOutcome } from './outcomes.mjs';
import { normalizeQuestionAnswers } from './questions.mjs';
import { encodeText } from './text-encoding.mjs';
import { gitCheckpoints, gitCommit, gitDiffSummary, gitRewind, hasGit } from './git.mjs';
import { PERMISSION_PRESETS } from './permissions.mjs';
import { COMPACTION_KEEP_TAIL_EVENTS, computeCompactionWatermark, distillSemanticSummary, extractDeterministicHighlights, mergeAnchoredSemantic } from './compaction.mjs';
import { defaultPolicy, normalizeEffort, formatTranscript } from './context-builder.mjs';
import { checkProviderPrivacyAllowed } from './privacy.mjs';
import { turnFinished, active, terminal, reconcileTodosForStatus, fault, taskSnapshot, validateAttachments, assertClipSupport, messageCharLimit, validateMessage, checkMessageLimit, withFollowups, copyWorkspaceSafely, MAX_SIDECARS_PER_TASK } from './runtime-helpers.mjs';

function attachmentsDigest(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return '';
  return sha256(JSON.stringify(attachments.map(a => ({
    name: String(a?.name || ''),
    mediaType: String(a?.mediaType || ''),
    dataUrl: String(a?.dataUrl || ''),
  }))));
}

export class RuntimeLifecycleMixin {
  async autoTitleTask(id, { force = false, signal = null } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(id);
    if (!task || task.fixtureId || task.crewMember) return { ok: false, skipped: true, task };
    if (this.getPrivacy().settings.ephemeralSession === true) {
      return { ok: false, skipped: true, reason: 'ephemeral', title: task.title, task };
    }
    if (!force && (task.titleSource === 'owner' || task.titleSource === 'ai')) {
      return { ok: true, skipped: true, title: task.title, source: task.titleSource, task };
    }
    if (this._retitlingTasks.has(id)) {
      return { ok: false, skipped: true, busy: true, task };
    }
    const burnEpoch = this._burnEpoch;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    this._retitlingTasks.add(id);
    this._bgSweepControllers.add(ctrl);
    const taskAborts = this._vizAborts?.get(id) || new Set();
    taskAborts.add(ctrl);
    if (this._vizAborts) this._vizAborts.set(id, taskAborts);
    try {
      const events = this.getRecentEvents(id, 24);
      const gen = await generateWittyChatTitle({ runtime: this, task, events, signal: ctrl.signal });
      if (this.closed || ctrl.signal.aborted || this._burnEpoch !== burnEpoch || this.getPrivacy().settings.ephemeralSession === true) {
        return { ok: false, closed: true };
      }
      let current;
      try { current = this.getTask(id); } catch { return { ok: false, deleted: true }; }
      const nextTitle = gen?.title ? String(gen.title).trim().slice(0, 140) : '';
      if (!nextTitle) return { ok: false, task: current };
      if (!force && current.titleSource === 'owner') {
        return { ok: true, skipped: true, title: current.title, source: 'owner', task: current };
      }
      const nextSource = gen.source === 'ai' ? 'ai' : 'heuristic';
      if (current.title === nextTitle && current.titleSource === nextSource) {
        return { ok: true, title: current.title, source: nextSource, providerId: gen.providerId || null, task: current };
      }
      const updated = this.store.updateTask(id, t => {
        if (!force && t.titleSource === 'owner') return t;
        t.title = nextTitle;
        t.titleSource = nextSource;
        return t;
      }, 'task.renamed', { from: current.title || '', to: nextTitle, source: nextSource, ...(gen.providerId ? { providerId: gen.providerId } : {}) });
      return { ok: true, title: updated.title, source: nextSource, providerId: gen.providerId || null, task: updated };
    } finally {
      this._bgSweepControllers.delete(ctrl);
      taskAborts.delete(ctrl);
      if (this._vizAborts && taskAborts.size === 0) this._vizAborts.delete(id);
      if (signal) signal.removeEventListener('abort', onAbort);
      this._retitlingTasks.delete(id);
    }
  }
  _maybeAutoTitleTask(id) {
    if (!this.autoTitle || this.closed || this._retitlingTasks.has(id)) return;
    if (this.getPrivacy().settings.ephemeralSession === true) return;
    let task;
    try { task = this.getTask(id); } catch { return; }
    if (!task || task.fixtureId || task.crewMember) return;
    if (task.titleSource === 'owner' || task.titleSource === 'ai' || task.titleSource === 'explicit') return;
    this.autoTitleTask(id, { force: false }).catch(() => {});
  }
  async forkTask(id, { title, fromHash, upToSeq } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const source = this.getTask(id);
    if (source.crewMember) throw fault('CREW_MEMBER', 'Control crew workers through their parent conversation.');
    this.crew.assertIdle(id);
    if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    if (active.has(source.status)) throw fault('TASK_ACTIVE', 'Pause the task before forking.');
    if (this.runs.has(id) || this.broker.locks.has(id)) throw fault('RUN_DRAINING', 'Previous work is still settling; retry fork shortly.');
    if (title !== undefined && (typeof title !== 'string' || title.trim().length > 200 || /[\0\r\n]/.test(title))) {
      throw fault('INVALID_TASK', 'Fork title must be a single-line string of at most 200 characters.');
    }
    if (fromHash !== undefined && fromHash !== null && fromHash !== '') {
      if (typeof fromHash !== 'string' || !/^[0-9a-f]{7,40}$/i.test(fromHash.trim())) {
        throw fault('INVALID_REWIND', 'Fork checkpoint hash must be 7–40 hexadecimal characters.');
      }
    }
    const parsedUpToSeq = (upToSeq !== undefined && upToSeq !== null && upToSeq !== '')
      ? Number(upToSeq)
      : null;
    if (parsedUpToSeq !== null && (!Number.isInteger(parsedUpToSeq) || parsedUpToSeq < 1)) {
      throw fault('INVALID_TASK', 'Fork sequence cutoff must be a positive integer.');
    }
    const newWorkspace = join(this.store.dataDir, 'workspaces', randomUUID());
    let createdId = null;
    let releaseLock;
    const lock = new Promise(resolve => { releaseLock = resolve; });
    this.broker.locks.set(id, lock);
    try {
      const needsCatalog = [...(source.providers || []), ...(source.answerRace?.models || []), ...(source.answerRace?.judge ? [source.answerRace.judge] : [])].some(pid => isCatalogModel(pid));
      if (needsCatalog && this.catalog?.list) await this.catalog.list().catch(() => {});
      await copyWorkspaceSafely(source.workspace, newWorkspace);
      if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
      let forkedFromHash = null;
      const headInfo = await hasGit(newWorkspace) ? (await gitCheckpoints(newWorkspace, { limit: 1 }))[0] : null;
      if (fromHash !== undefined && fromHash !== null && fromHash !== '') {
        const needle = fromHash.trim().toLowerCase();
        if (headInfo && (headInfo.hash.toLowerCase() === needle || headInfo.hash.toLowerCase().startsWith(needle))) {
          forkedFromHash = headInfo.hash;
        } else {
          const rewound = await gitRewind(newWorkspace, { hash: needle });
          forkedFromHash = rewound.hash;
        }
      } else {
        forkedFromHash = headInfo?.hash || null;
      }

      if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
      const recentEvents = this.getRecentEvents(id, 30);
      const lastModelMsg = recentEvents.findLast(e => e.type === 'model.response' && e.data?.response?.type === 'message' && e.data.response.text)?.data?.response?.text?.slice(0, 400) || null;
      const recentTools = recentEvents.filter(e => e.type === 'tool.completed').slice(-6).map(e => ({
        name: e.data?.name,
        ok: toolSucceeded(e.data)
      }));
      const ensuredSource = this._ensureLiveProviderTask(source);
      const liveSourceProviders = (ensuredSource.providers || []).filter(pid => {
        const p = this.selectedProvider(pid, source.workspaceKind);
        return Boolean(p && p.available !== false && !p.closed);
      });
      const forkProviders = liveSourceProviders.length ? liveSourceProviders : [...(ensuredSource.providers || [])];
      const forkTitle = (typeof title === 'string' && title.trim()) ? title.trim() : `${source.title} (fork)`.slice(0, 200);
      const created = await this.createTask({
        title: forkTitle,
        objective: source.objective,
        constraints: structuredClone(source.constraints || []),
        workspace: newWorkspace,
        workspaceKind: source.workspaceKind,
        providers: forkProviders,
        policy: structuredClone(source.policy),
        execution: structuredClone(source.execution),
        checks: structuredClone(source.checks || []),
        persona: source.persona,
        effort: source.effort || 'medium',
        contextMode: source.contextMode || 'unified',
        generation: structuredClone(source.generation || {}),
        answerRace: structuredClone(source.answerRace || null),
        planMode: Boolean(source.planMode),
        fixtureId: source.fixtureId || null,
        acceptance: structuredClone(source.acceptance || null),
        ...(Array.isArray(source.permissionRules) ? { permissionRules: structuredClone(source.permissionRules) } : {}),
        todos: Array.isArray(source.todos) ? structuredClone(source.todos) : []
      });
      createdId = created.id;
      const sourceEvents = activeHistory(source, this.getEvents(id));
      const slicedEvents = parsedUpToSeq !== null
        ? sourceEvents.filter(ev => !Number.isInteger(ev.seq) || ev.seq <= parsedUpToSeq)
        : sourceEvents;
      this.store.copyConversationHistory(created.id, slicedEvents);
      const keptFollowupIds = parsedUpToSeq !== null
        ? new Set(slicedEvents.flatMap(ev => ev.type === 'user.message' && ev.data?.id ? [ev.data.id] : (ev.type === 'user.messages.applied' && Array.isArray(ev.data?.ids) ? ev.data.ids : [])))
        : null;
      const preserveCompleted = source.workspaceKind === 'conversation' && source.status === 'completed';
      return this.store.updateTask(created.id, current => {
        current.status = preserveCompleted ? 'completed' : 'paused';
        if (preserveCompleted) {
          current.completionKind = source.completionKind || 'answered';
          current.completedAt = new Date().toISOString();
        }
        current.parentTaskId = source.id;
        current.forkedFromHash = forkedFromHash;
        if (source.sourcePath) current.sourcePath = source.sourcePath;
        if (source.importManifest) current.importManifest = structuredClone(source.importManifest);
        if (source.initialSnapshot?.files) {
          const priorApps = source.sourcePath ? this.store.getSourceApplications(source.id) : [];
          if (priorApps.length) {
            try {
              const baseMap = this.sourceChanges.base(source);
              const origByPath = new Map(source.initialSnapshot.files.map(f => [f.path, f]));
              current.initialSnapshot = {
                ...structuredClone(source.initialSnapshot),
                files: [...baseMap.entries()].map(([p, applied]) => {
                  const original = origByPath.get(p);
                  if (original && (original.sha256 || null) === applied.hash) return structuredClone(original);
                  const text = typeof applied.content === 'string';
                  // Like a snapshot, keep no text for a file in an older encoding.
                  return { path: p, content: text && !applied.encoding ? applied.content : null, ...(applied.encoding ? { encoding: applied.encoding } : {}),
                    bytes: text ? encodeText(applied.content, applied.encoding)?.length ?? 0 : 0, sha256: applied.hash };
                }),
              };
            } catch {
              current.initialSnapshot = structuredClone(source.initialSnapshot);
            }
          } else {
            current.initialSnapshot = structuredClone(source.initialSnapshot);
          }
        }
        if (Array.isArray(source.followups) && source.followups.length) {
          const nextFollowups = keptFollowupIds
            ? source.followups.filter(f => f?.id && keptFollowupIds.has(f.id))
            : source.followups;
          current.followups = structuredClone(nextFollowups);
          current.contractVersion = nextFollowups.at(-1)?.contractVersion || 1;
          current.checksContractVersion = Math.min(source.checksContractVersion || 1, current.contractVersion);
        }
        return current;
      }, 'task.forked', {
        parentTaskId: source.id,
        parentTitle: source.title,
        forkedFromHash,
        objective: source.objective.slice(0, 500),
        recentProgress: {
          parentStatus: source.status,
          parentCalls: source.calls,
          lastSummary: lastModelMsg,
          recentTools
        },
        source: 'owner'
      });
    } catch (cause) {
      if (createdId) { try { this.store.purgeTask(createdId); } catch {} }
      await fs.rm(newWorkspace, { recursive: true, force: true }).catch(() => {});
      throw cause;
    } finally {
      if (this.broker.locks.get(id) === lock) this.broker.locks.delete(id);
      releaseLock();
    }
  }
  async exportTranscript(id) {
    const task = this.getTask(id);
    const events = this.getEvents(id);
    const operations = this.getOperations(id);
    const diffStat = await hasGit(task.workspace) ? await gitDiffSummary(task.workspace) : '';
    return formatTranscript({ task, events, operations, diffStat });
  }
  async commitWorkspace(id, { message = 'checkpoint' } = {}) {
    const task = this._assertOwnerSettingsIdle(id);
    if (task.workspaceMode === 'live_ro') {
      throw Object.assign(new Error('Workspace is opened in read-only live mode; git commits are disabled.'), { status: 403, code: 'WORKSPACE_READ_ONLY', boundaryCategory: 'workspace_scope' });
    }
    const rawMsg = message === undefined || message === null || message === '' ? 'checkpoint' : message;
    if (typeof rawMsg !== 'string' || !rawMsg.trim() || rawMsg.trim().length > 500 || rawMsg.includes('\0')) {
      throw fault('INVALID_COMMIT', 'Commit message must be 1–500 characters.');
    }
    const cleanMsg = rawMsg.trim();
    let releaseLock;
    const lock = new Promise(resolve => { releaseLock = resolve; });
    this.broker.locks.set(id, lock);
    try {
      const result = await gitCommit(task.workspace, { message: cleanMsg });
      if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
      if (result.committed) {
        this.store.appendEvent(id, 'git.checkpoint', { hash: result.hash, message: cleanMsg, summary: result.summary, source: 'owner' });
      }
      const checkpoints = await gitCheckpoints(task.workspace, { limit: 25 });
      return { ok: true, committed: result.committed, hash: result.hash, summary: result.summary, checkpoints };
    } finally {
      if (this.broker.locks.get(id) === lock) this.broker.locks.delete(id);
      releaseLock();
    }
  }
  _selectCompactionProvider(task, preferred = null) {
    const privacy = this.getPrivacy().settings;
    const candidates = [];
    const overseer = this._resolveOverseer();
    if (overseer?.provider) candidates.push(overseer.provider);
    if (preferred) candidates.push(preferred);
    const activeProv = this.selectedProvider(task?.providerId, task?.workspaceKind) || this.providers.get(task?.providerId);
    if (activeProv) candidates.push(activeProv);
    const seen = new Set();
    for (const cand of candidates) {
      if (!cand || seen.has(cand.id)) continue;
      seen.add(cand.id);
      if (cand.available === false || cand.closed || cand.kind === 'scripted') continue;
      const gate = checkProviderPrivacyAllowed(cand, privacy);
      if (gate.allowed) return cand;
    }
    return null;
  }
  _buildWorkingSummary(task, snapshot, events = [], reason = 'owner', { semantic = null, keepTail = COMPACTION_KEEP_TAIL_EVENTS } = {}) {
    const active = activeHistory(task, events);
    const prevSummary = task.workingSummary || null;
    const prevWatermark = Number.isInteger(prevSummary?.compactedBeforeSeq) ? prevSummary.compactedBeforeSeq : 0;
    const { compactedBeforeSeq: computedWatermark, foldedCount, foldedEvents } = computeCompactionWatermark(active, keepTail);
    const compactedBeforeSeq = Math.max(prevWatermark, computedWatermark);
    const newlyFolded = foldedEvents.filter(e => !prevWatermark || e.seq > prevWatermark);
    const highlights = extractDeterministicHighlights(task, newlyFolded.length ? newlyFolded : foldedEvents, prevSummary);

    const initialMap = new Map((task.initialSnapshot?.files || []).map(file => [file.path, file.sha256]));
    const currentMap = new Map((snapshot?.files || []).map(file => [file.path, file.sha256]));
    const modifiedFiles = [];
    for (const [filePath, hash] of currentMap) {
      if (!initialMap.has(filePath)) modifiedFiles.push({ path: filePath, status: 'added' });
      else if (initialMap.get(filePath) !== hash) modifiedFiles.push({ path: filePath, status: 'modified' });
    }
    for (const filePath of initialMap.keys()) {
      if (!currentMap.has(filePath)) modifiedFiles.push({ path: filePath, status: 'deleted' });
    }
    const incidentFailing = (task.lastIncident?.checks || []).filter(check => check.status !== 'pass');
    const verificationFailing = (task.verification?.checks || []).filter(check => check.status !== 'pass');
    const rawFailing = (task.routing?.probeProgress?.failing?.length ? task.routing.probeProgress.failing : null)
      || (incidentFailing.length ? incidentFailing : null)
      || (verificationFailing.length ? verificationFailing : []);
    const latestFailingChecks = rawFailing.slice(0, 8).map(check => ({
      name: String(check.name || '').slice(0, 120),
      detail: String(check.detail || '').slice(0, 240)
    }));
    const recentAttempts = (task.routing?.attempts || []).slice(-8).map(item => ({
      providerId: String(item.providerId || '').slice(0, 120),
      strategy: String(item.strategy || 'continue').slice(0, 80),
      call: item.call ?? null
    }));
    const recentActions = active
      .filter(event => event.type === 'tool.completed')
      .slice(-10)
      .map(event => ({
        name: String(event.data?.name || ''),
        ok: toolSucceeded(event.data),
        ...(event.data?.result?.path ? { path: String(event.data.result.path).slice(0, 200) } : {}),
        ...(event.data?.result?.error?.code ? { errorCode: String(event.data.result.error.code).slice(0, 80) } : {})
      }));
    const highWater = (task.routing?.probeHighWater || 0) > 0 ? {
      passed: task.routing.probeHighWater,
      total: task.routing?.probeProgress?.total || null,
      provider: task.routing?.probeHighWaterProvider || null,
      atCall: task.routing?.probeHighWaterCall || null
    } : null;
    const todos = Array.isArray(task.todos) ? task.todos : [];
    const doneTodos = todos.filter(t => t.status === 'done').length;
    const remainingTodos = todos.filter(t => t.status !== 'done').slice(0, 12).map(t => ({ id: t.id, status: t.status, text: String(t.text || '').slice(0, 180) }));
    const mergedSemantic = semantic || prevSummary?.semantic || null;
    // Keep continuity hints without storing command arguments or private browser URLs.
    const liveDaemons = (this.broker?.daemons?.logs?.(task.id)?.processes || [])
      .filter(p => p?.running).slice(0, 4).map(p => ({ processId: p.processId }));
    const liveBrowserUrl = this.broker?.browser?.agentOrigin?.(task.id);
    const inspectedSet = new Set(Array.isArray(prevSummary?.activeRuntime?.inspectedFiles) ? prevSummary.activeRuntime.inspectedFiles : []);
    for (const ev of active) {
      if (ev.type === 'tool.completed' && toolSucceeded(ev.data) && ['repo.read', 'repo.patch', 'repo.write'].includes(ev.data?.name)) {
        const p = ev.data?.result?.path || ev.data?.args?.path;
        if (typeof p === 'string' && p.trim()) inspectedSet.add(p.trim().slice(0, 180));
      }
    }
    const inspectedFiles = [...inspectedSet].slice(-15);
    const activeRuntime = (liveDaemons.length || liveBrowserUrl || inspectedFiles.length)
      ? {
        ...(liveDaemons.length ? { daemons: liveDaemons } : {}),
        ...(liveBrowserUrl ? { browserUrl: liveBrowserUrl } : {}),
        ...(inspectedFiles.length ? { inspectedFiles } : {}),
      }
      : null;
    return {
      compactedAt: new Date().toISOString(),
      reason: String(reason).slice(0, 60),
      compactedBeforeSeq,
      foldedEventCount: prevWatermark > 0 ? (prevSummary?.foldedEventCount || 0) + newlyFolded.length : foldedCount,
      calls: task.calls,
      compactedAtCalls: task.calls,
      recoveries: task.recoveries,
      providerId: task.providerId,
      snapshotHash: snapshot?.snapshotHash || task.lastSnapshotHash || null,
      modifiedFiles: modifiedFiles.slice(0, 30),
      ...(todos.length ? { todoProgress: { done: doneTodos, total: todos.length, remaining: remainingTodos } } : {}),
      latestFailingChecks,
      recentAttempts,
      recentActions,
      highWater,
      ...(activeRuntime ? { activeRuntime } : {}),
      ...(highlights.userClarifications.length ? { userClarifications: highlights.userClarifications } : {}),
      ...(highlights.failedApproaches.length ? { failedApproaches: highlights.failedApproaches } : {}),
      ...(highlights.keyFindings.length ? { keyFindings: highlights.keyFindings } : {}),
      ...(highlights.workingNotes.length ? { workingNotes: highlights.workingNotes } : {}),
      ...(mergedSemantic ? { semantic: mergedSemantic } : {}),
      note: 'Hybrid structural + semantic handoff memory (ground-truth modifiedFiles/checks/todos + distilled decisions, ruled-out approaches, and user clarifications). Events <= compactedBeforeSeq are folded here and remain searchable via task.history.'
    };
  }
  async _compactHybrid(id, task, snapshot, reason = 'owner', { signal, allowSemantic = true, provider = null, keepTail = COMPACTION_KEEP_TAIL_EVENTS, expectedEpoch = null } = {}) {
    const events = this._workingHistory(task);
    const active = activeHistory(task, events);
    const prevWatermark = Number.isInteger(task.workingSummary?.compactedBeforeSeq) ? task.workingSummary.compactedBeforeSeq : 0;
    const { foldedEvents } = computeCompactionWatermark(active, keepTail);
    const newlyFolded = foldedEvents.filter(e => !prevWatermark || e.seq > prevWatermark);
    const structural = this._buildWorkingSummary(task, snapshot, events, reason, { keepTail });

    let semantic = null, charge = null;
    if (allowSemantic && !task.fixtureId && (newlyFolded.length > 0 || (reason === 'owner' && active.length > 0))) {
      const summarizer = this._selectCompactionProvider(task, provider);
      if (summarizer) {
        semantic = await distillSemanticSummary({
          provider: summarizer,
          task,
          structuralSummary: structural,
          foldedEvents: newlyFolded.length ? newlyFolded : active.slice(-40),
          previousSemantic: task.workingSummary?.semantic || null,
          transparency: this.getTransparencyConfig(),
          ...this.outboundOptions(),
          signal,
          onResponse: response => { charge = current => chargeTask(current, summarizer, response, this.modelCatalog); },
        });
      }
    }
    if (this.closed || signal?.aborted) return null;
    const anchoredSemantic = mergeAnchoredSemantic(task.workingSummary?.semantic || null, semantic);
    // Retaining an earlier summary is not a successful refresh.
    const finalSummary = { ...structural, semanticDistilled: Boolean(semantic) };
    if (anchoredSemantic) finalSummary.semantic = anchoredSemantic;
    return this.store.updateTask(id, current => {
      charge?.(current);
      if (expectedEpoch !== null && (current.epoch !== expectedEpoch || current.eventSeq !== task.eventSeq)) {
        return current;
      }
      current.workingSummary = finalSummary;
      current.stallSignature = null;
      current.stallTurns = 0;
      // Compaction folds prior repo.read/inspection outputs out of hot context; clear
      // seenObservationHashes so re-reading compacted files isn't falsely flagged as NO_PROGRESS.
      if (current.progressState && typeof current.progressState === 'object') {
        current.progressState = {
          ...current.progressState,
          seenObservationHashes: [],
          noNewObservationTurns: 0,
        };
      }
      current.noWriteTurns = 0;
      // Compaction changes the transcript, not the workspace or owner request.
      // Keep bounded tool references and any pending text-only turn.
      return current;
    });
  }
  async compactTask(id, { reason = 'owner', allowSemantic } = {}) {
    const task = this._assertOwnerSettingsIdle(id);
    const snapshot = await taskSnapshot(task.workspace);
    const provider = this.selectedProvider(task.providerId, task.workspaceKind);
    let beforePct = null;
    try {
      beforePct = this._buildDispatchContext(id, { task, snapshot, provider }).manifest.utilizationPct;
    } catch {}
    const ac = new AbortController();
    let abortSet = this._vizAborts.get(id);
    if (!abortSet) { abortSet = new Set(); this._vizAborts.set(id, abortSet); }
    abortSet.add(ac);
    let updated;
    try {
      updated = await this._compactHybrid(id, task, snapshot, reason, {
        allowSemantic: allowSemantic !== undefined ? Boolean(allowSemantic) : !task.fixtureId,
        provider,
        expectedEpoch: task.epoch,
        signal: ac.signal,
      });
    } finally {
      abortSet.delete(ac);
      if (!abortSet.size) this._vizAborts.delete(id);
    }
    if (this.closed || ac.signal.aborted) throw fault('ABORTED', 'Compaction cancelled.');
    if (!updated || updated.epoch !== task.epoch || updated.eventSeq !== task.eventSeq) return this.getTask(id);
    let afterPct = null;
    try {
      afterPct = this._buildDispatchContext(id, { task: updated, snapshot, provider }).manifest.utilizationPct;
    } catch {}
    const summary = updated.workingSummary;
    this.store.appendEvent(id, 'task.compacted', {
      reason,
      calls: updated.calls,
      ...(beforePct !== null ? { utilizationBeforePct: beforePct } : {}),
      ...(afterPct !== null ? { utilizationAfterPct: afterPct } : {}),
      compactedBeforeSeq: summary?.compactedBeforeSeq || 0,
      foldedEvents: summary?.foldedEventCount || 0,
      semanticDistilled: Boolean(summary?.semanticDistilled),
      modifiedFiles: summary?.modifiedFiles?.length || 0,
      failingChecks: summary?.latestFailingChecks?.length || 0,
      source: reason === 'owner' ? 'owner' : 'controller'
    });
    return this.getTask(id);
  }
  setEffort(id, effort) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const normalized = normalizeEffort(effort);
    const task = this.getTask(id);
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot change effort.');
    return this.store.updateTask(id, current => {
      // Keep the outgoing model's remaining tool turns on their original settings.
      if (current.pendingProviders?.length) {
        current.pendingEffort = normalized;
        return current;
      }
      current.effort = normalized;
      if (current.routing?.requestProfiles && typeof current.routing.requestProfiles === 'object') {
        for (const prof of Object.values(current.routing.requestProfiles)) {
          if (prof && typeof prof === 'object' && 'reasoningCap' in prof) delete prof.reasoningCap;
        }
      }
      return current;
    }, 'task.effort', { effort: normalized, source: 'owner', ...(task.pendingProviders?.length ? { queued: true } : {}) });
  }
  setPlanMode(id, enabled) {
    if (typeof enabled !== 'boolean') throw fault('INVALID_TASK', 'planMode enabled must be a boolean.');
    const task = this._assertOwnerSettingsIdle(id);
    if (task.status === 'completed' && task.workspaceKind !== 'conversation') throw fault('TASK_TERMINAL', 'Completed tasks are read-only; send a follow-up message to continue in Plan or Build mode.');
    if (enabled) this.broker.projectConnections?.revoke(id);
    return this.store.updateTask(id, current => {
      current.planMode = enabled;
      current.epoch += 1;
      if (current.blocker?.code === 'PLAN_READY' && !enabled) current.blocker = null;
      return current;
    }, 'task.plan_mode', { planMode: enabled, source: 'owner' });
  }
  setContextMode(id, mode) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const normalized = String(mode || '').trim().toLowerCase();
    if (!['clean', 'minimal', 'unified', 'full'].includes(normalized)) {
      throw fault('INVALID_TASK', 'contextMode must be "clean", "minimal", "unified", or "full".');
    }
    const task = this.getTask(id);
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot change context mode.');
    const isRunning = this.runs.has(id) || this.broker.locks.has(id) || ['running', 'recovering', 'verifying'].includes(task.status);
    const updated = this.store.updateTask(id, current => {
      current.contextMode = normalized;
      if (!isRunning) current.epoch += 1;
      return current;
    }, 'task.context_mode', { contextMode: normalized, source: 'owner' });
    if (normalized === 'clean') {
      try { this.store.removeChatTurnsFromFts?.(id); } catch {}
    }
    if (!isRunning) {
      for (const p of new Set(this.providers.values())) {
        try { p?.dropTaskSession?.(id)?.catch?.(() => {}); } catch {}
      }
    }
    return updated;
  }
  async listCheckpoints(id, { limit = 25 } = {}) {
    const task = this.getTask(id);
    return gitCheckpoints(task.workspace, { limit });
  }
  async rewindTask(id, stepsOrOptions = 1) {
    const opts = typeof stepsOrOptions === 'object' && stepsOrOptions !== null ? stepsOrOptions : { steps: stepsOrOptions };
    const hasHash = opts.hash !== undefined && opts.hash !== null;
    if (hasHash) {
      if (typeof opts.hash !== 'string' || !/^[0-9a-f]{7,40}$/i.test(opts.hash.trim())) {
        throw fault('INVALID_REWIND', 'Checkpoint hash must be 7–40 hexadecimal characters.');
      }
    } else {
      const steps = opts.steps === undefined ? 1 : opts.steps;
      if (!Number.isInteger(steps) || steps < 1 || steps > 50) throw fault('INVALID_REWIND', 'Rewind steps must be an integer from 1 to 50.');
    }
    const task = this._assertOwnerSettingsIdle(id);
    if (task.workspaceMode === 'live_ro') {
      throw Object.assign(new Error('Workspace is opened in read-only live mode; git rewind is disabled.'), { status: 403, code: 'WORKSPACE_READ_ONLY', boundaryCategory: 'workspace_scope' });
    }
    // A live folder's history is the owner's own. Going back resets their branch and deletes unsaved work, so "one step back" never applies there.
    if (task.workspaceMode === 'live_rw' && !(hasHash && opts.confirmLive === true)) {
      throw Object.assign(new Error('Undo is off in a live folder. It would remove your own last commit and unsaved work. Reject edits in Changes, or restore a commit you choose from the checkpoint list.'), { status: 409, code: 'LIVE_FOLDER_UNDO' });
    }
    // Acquire the broker's workspace fence synchronously, before git can yield.
    // Run/resume, source changes, acceptance and owner edits all honor this lock.
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    this.broker.locks.set(id, lock);
    try {
      this._abortTaskSidecars(id);
      await Promise.all([...new Set(this.providers.values())].map(p => p?.dropTaskSession?.(id).catch(() => {})));
      const rewind = await gitRewind(task.workspace, hasHash ? { hash: opts.hash.trim(), live: task.workspaceMode === 'live_rw' } : (opts.steps === undefined ? 1 : opts.steps));
      const snapshot = await taskSnapshot(task.workspace);
      const updated = this.store.updateTask(id, current => {
        current.epoch += 1;
        current.verification = null;
        current.workingSummary = null;
        current.pendingApproval = null;
        current.approvedOnceCall = null;
        if (current.blocker?.code === 'APPROVAL_REQUIRED') current.blocker = null;
        if (current.routing) {
          delete current.routing.probeHighWater;
          delete current.routing.bestSnapshot;
        }
        current.lastSnapshotHash = snapshot.snapshotHash;
        current.stallSignature = null;
        current.stallTurns = 0;
        current.noWriteTurns = 0;
        current.recentToolCalls = [];
        if (current.status === 'completed') {
          current.status = 'paused'; current.completionKind = null;
          delete current.completedAt; delete current.acceptedSnapshotHash;
        }
        return current;
      }, 'task.rewound', { ...rewind, snapshotHash: snapshot.snapshotHash, source: 'owner' });
      return { task: updated, rewind };
    } finally {
      if (this.broker.locks.get(id) === lock) this.broker.locks.delete(id);
      release();
    }
  }
  async submitMessage(id, message, messageId, mode = 'steer', attachments, tries = 0) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    validateMessage(message, messageId);
    const validAttachments = validateAttachments(attachments);
    if (!['steer', 'queue', 'parallel'].includes(mode)) throw fault('INVALID_MESSAGE', 'Choose steer, queue, or parallel.');
    this._settleUnsavedFailure(id);
    let task = this.getTask(id);
    // If a task just paused or completed and its run() promise is still finishing teardown/memory hooks,
    // wait boundedly so the follow-up doesn't strand on a paused task or falsely reject with TASK_TERMINAL.
    if (!active.has(task.status) && this.runs.has(id)) {
      const drainingEntry = this.runs.get(id);
      if (drainingEntry?.promise) {
        await Promise.race([
          drainingEntry.promise.catch(() => {}),
          delay(2500).catch(() => {}),
        ]);
        if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
        task = this.getTask(id);
      }
    }
    const isRunning = active.has(task.status) || this.runs.has(id);

    const validAttachmentsHash = attachmentsDigest(validAttachments);
    if (messageId) {
      const known = [...(task.followups || []), ...(task.pendingMessages || []), ...(task.deferredMessages || [])].find(item => item.id === messageId);
      if (known) {
        const knownAttachHash = typeof known.attachmentsHash === 'string' ? known.attachmentsHash : attachmentsDigest(known.attachments);
        if (known.message !== message || knownAttachHash !== validAttachmentsHash) throw fault('MESSAGE_ID_CONFLICT', 'This message ID already belongs to a different message or attachment payload.');
        return { task, queued: Boolean([...(task.pendingMessages || []), ...(task.deferredMessages || [])].some(item => item.id === messageId)), duplicate: true };
      }
      const knownParallel = (task.routing?.parallelMessages || []).find(item => item.id === messageId);
      if (knownParallel) {
        const knownParallelAttachHash = typeof knownParallel.attachmentsHash === 'string' ? knownParallel.attachmentsHash : '';
        if (knownParallel.message !== message || knownParallelAttachHash !== validAttachmentsHash) throw fault('MESSAGE_ID_CONFLICT', 'This message ID already belongs to a different message or attachment payload.');
        return { task, queued: false, parallel: true, workerId: knownParallel.workerId, duplicate: true };
      }
      if (this.store.hasRemovedMessage(id, messageId)) throw fault('MESSAGE_REMOVED', 'This message was removed. Send it again with a new message ID.');
    }

    if (validAttachments.length) assertClipSupport(validAttachments, this.selectedProvider(task.pendingProviders?.[0] || task.providerId, task.workspaceKind), task.answerRace);
    if (mode === 'steer' && validAttachments.length && task.pendingMessages?.length) {
      // Steer messages can be coalesced into one provider request.
      validateAttachments([...task.pendingMessages.flatMap(m => m.attachments || []), ...validAttachments]);
    }

    // Parallel sidecar interjection: runs concurrently in the same thread without interrupting the main agent!
    if (mode === 'parallel' && (isRunning || this.crew.busy(id))) {
      if (task.status === 'cancelled' || (isRunning && terminal.has(task.status))) {
        throw fault('TASK_TERMINAL', 'This task cannot receive parallel instructions.');
      }
      if ((this._sidecars.get(id)?.size || 0) >= MAX_SIDECARS_PER_TASK) {
        throw fault('SIDECAR_LIMIT', `Up to ${MAX_SIDECARS_PER_TASK} parallel sidecars can run concurrently per task. Wait for one to finish.`);
      }
      const checked = await runLifecycleHooks('UserPromptSubmit', task, '', {}, { prompt: message });
      if (checked.blocked) throw fault('HOOK_BLOCKED', `A hook stopped this message: ${checked.reason || 'no reason given'}`);
      const workerId = `sidecar-${randomUUID().slice(0, 8)}`;
      if (messageId) {
        let dupWorkerId = null;
        this.store.updateTask(id, current => {
          current.routing ||= {};
          current.routing.parallelMessages ||= [];
          const existingP = current.routing.parallelMessages.find(item => item.id === messageId);
          if (existingP) {
            const existingAttachHash = typeof existingP.attachmentsHash === 'string' ? existingP.attachmentsHash : '';
            if (existingP.message !== message || existingAttachHash !== validAttachmentsHash) throw fault('MESSAGE_ID_CONFLICT', 'This message ID already belongs to a different message or attachment payload.');
            dupWorkerId = existingP.workerId;
            return current;
          }
          current.routing.parallelMessages.push({
            id: messageId,
            message,
            ...(validAttachmentsHash ? { attachmentsHash: validAttachmentsHash } : {}),
            workerId,
            createdAt: new Date().toISOString(),
          });
          if (current.routing.parallelMessages.length > 50) current.routing.parallelMessages = current.routing.parallelMessages.slice(-50);
          return current;
        });
        if (dupWorkerId) {
          return { task: this.getTask(id), queued: false, parallel: true, workerId: dupWorkerId, duplicate: true };
        }
      }
      let sidecar;
      try {
        sidecar = await this.runParallelSidecar(id, message, validAttachments, { workerId });
      } catch (err) {
        if (messageId) {
          try {
            this.store.updateTask(id, current => {
              if (Array.isArray(current.routing?.parallelMessages)) {
                current.routing.parallelMessages = current.routing.parallelMessages.filter(item => !(item.id === messageId && item.workerId === workerId));
              }
              return current;
            });
          } catch {}
        }
        throw err;
      }
      this.autopilot?.onUserMessage?.(id);
      return { task: this.getTask(id), queued: false, parallel: true, workerId: sidecar.workerId };
    }

    // If a Crew run is active and the user steers, forward cleanly to active non-verifier crew workers without recursing!
    if (this.crew.busy(id)) {
      if (mode === 'steer') {
        this.autopilot?.onUserMessage?.(id);
        const crewRec = this.crew.record?.(id);
        const targets = Object.entries(crewRec?.members || {})
          .filter(([role, workerTaskId]) => role !== 'verifier' && typeof workerTaskId === 'string' && workerTaskId)
          .map(([, workerTaskId]) => workerTaskId);
        const steered = [];
        for (const wid of targets) {
          const receipt = await this.queueWorkerSteer(id, wid, message);
          if (receipt.target === 'crew_worker') steered.push(receipt);
        }
        if (!steered.length) {
          this.store.appendEvent(id, 'conclave.steered', { workerId: 'crew', message: String(message).slice(0, 500), delivery: 'note' });
          this._emitStream(id, { type: 'conclave.steered', workerId: 'crew', message: String(message).slice(0, 500) });
        }
        return { task: this.getTask(id), queued: steered.length > 0, steeredCrew: true, steeredCount: steered.length };
      }
      this.crew.assertIdle(id);
    }
    // With prompt hooks, an idle chat queues the message too: hooks clear it before it joins the conversation.
    const viaQueue = isRunning || task.pendingMessages?.length || task.deferredMessages?.length || (task.status !== 'cancelled' && (await discoverHooks(task)).UserPromptSubmit.length > 0);
    if (viaQueue) {
      if (task.status === 'cancelled') {
        throw fault('TASK_TERMINAL', 'This task cannot receive queued instructions.');
      }
      if (!active.has(task.status) && this.runs.has(id)) {
        throw fault('RUN_DRAINING', 'Previous work is still settling; retry shortly.');
      }
    }
    if (viaQueue) {
      const shouldStart = !isRunning;
      if (shouldStart) {
        if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
        if (this.broker.locks.has(id)) throw fault('RUN_DRAINING', 'Previous work is still settling; retry shortly.');
        if (await this._reconcileIdleOperations(id) > 0) task = this.getTask(id);
        if (this.getOperations(id).some(operation => !['succeeded', 'failed'].includes(operation.status))) {
          throw fault('OUTCOME_UNKNOWN', 'Reconcile unresolved operations before changing the task requirements.');
        }
      }
      // Another message or the end of the stopped run can land while this one waits above. Writing the older copy would erase it, so start again from the new state.
      if (this.getTask(id).version !== task.version) {
        if (tries >= 5) throw fault('MESSAGE_STALE', 'This chat is changing right now. Send the message again.');
        return this.submitMessage(id, message, messageId, mode, attachments, tries + 1);
      }
      this.autopilot?.onUserMessage?.(id);
      const pending = {
        id: messageId || randomUUID(),
        message,
        createdAt: new Date().toISOString(),
        mode: mode === 'queue' ? 'queue' : 'steer',
        ...(validAttachments.length ? { attachments: validAttachments, attachmentsHash: validAttachmentsHash } : {}),
      };
      const field = mode === 'queue' ? 'deferredMessages' : 'pendingMessages';
      const baseForPending = shouldStart ? this._ensureLiveProviderTask(task) : task;
      const proposed = { ...baseForPending, lastMessageAt: new Date().toISOString(), [field]: [...(task[field] || []), pending] };
      if (shouldStart && !proposed.pendingMessages?.length && proposed.deferredMessages?.length) {
        const [nextDeferred, ...restDeferred] = proposed.deferredMessages;
        proposed.pendingMessages = [nextDeferred];
        proposed.deferredMessages = restDeferred;
      }
      checkMessageLimit([...(task.followups || []), ...(proposed.pendingMessages || []), ...(proposed.deferredMessages || [])]);
      if (!task.crewMember && !task.fixtureId && !task.policy?.explicitMaxCalls) {
        const curMax = Number(task.policy?.maxCalls || 0);
        const curCalls = Number(task.calls || 0);
        if (curMax < 100000 && (curMax - curCalls) < 3000) {
          proposed.policy = { ...(task.policy || defaultPolicy), maxCalls: Math.min(100000, Math.max(curMax, curCalls + 3000)) };
        }
      }
      if (shouldStart) {
        proposed.status = 'queued';
        proposed.blocker = null;
        proposed.pendingApproval = null;
        proposed.completionKind = null;
        delete proposed.completedAt;
      }
      const { attachments: _eventAttachments, ...pendingForEvent } = pending;
      const updated = this.store.updateTask(id, () => proposed, 'user.message.queued', {
        ...pendingForEvent,
        ...(validAttachments.length ? { attachmentCount: validAttachments.length } : {}),
        source: 'owner',
      });
      // Instant Steer Preemption: if an LLM call is actively thinking/streaming with no mutating tool running,
      // abort it cleanly via AbortController / ACP session/cancel so the agent pivots in ~1–2s!
      let didPreempt = false;
      if (mode === 'steer' && isRunning && this._activeTurnAbort.has(id)) {
        this._turnPreempted.add(id);
        didPreempt = true;
        try { this._activeTurnAbort.get(id)(); } catch {}
      }
      return {
        task: updated,
        queued: true,
        preempted: didPreempt,
        ...(shouldStart ? { start: true } : {}),
      };
    }
    return { task: await this.addMessage(id, message, messageId, validAttachments), queued: false, start: true };
  }
  sendQueuedMessageNow(id, { messageId, expectedMessage }) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    validateMessage(expectedMessage, messageId);
    this.crew.assertIdle(id);
    const task = this.getTask(id);
    const field = ['pendingMessages', 'deferredMessages'].find(key => task[key]?.some(item => item.id === messageId));
    const item = field ? task[field].find(item => item.id === messageId) : task.followups?.find(item => item.id === messageId);
    if (!item) throw fault('MESSAGE_NOT_PENDING', 'This message is no longer queued. Refresh the conversation.');
    if (item.message !== expectedMessage) throw fault('MESSAGE_STALE', 'This queued message changed. Review it before sending.');
    // A retry after consumption must acknowledge the original delivery, never send it twice.
    if (!field) return { task, duplicate: true, queued: false };
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot send queued messages.');
    if (task.pendingApproval) throw fault('APPROVAL_PENDING', 'Review the pending approval before sending a queued message.');
    if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    const isRunning = active.has(task.status);
    if (!isRunning && (this.runs.has(id) || this.broker.locks.has(id))) throw fault('RUN_DRAINING', 'Previous work is still settling; retry shortly.');
    if (!isRunning) this._settleHarmlessOperations(id);
    if (!isRunning && this.getOperations(id).some(operation => !['succeeded', 'failed'].includes(operation.status))) {
      throw fault('OUTCOME_UNKNOWN', 'Reconcile unresolved operations before sending queued messages.');
    }
    if (field === 'pendingMessages' && isRunning) return { task, duplicate: true, queued: true };
    const proposed = { ...(isRunning ? task : this._ensureLiveProviderTask(task)) };
    if (field === 'deferredMessages') {
      proposed.deferredMessages = task.deferredMessages.filter(message => message.id !== messageId);
      proposed.pendingMessages = [...(task.pendingMessages || []), { ...item, mode: 'steer' }];
    }
    if (!isRunning) {
      proposed.status = 'queued';
      proposed.blocker = null;
      proposed.completionKind = null;
      delete proposed.completedAt;
      const maxCalls = Number(task.policy?.maxCalls || 0), calls = Number(task.calls || 0);
      if (!task.fixtureId && !task.policy?.explicitMaxCalls && maxCalls < 100000 && maxCalls - calls < 3000) {
        proposed.policy = { ...(task.policy || defaultPolicy), maxCalls: Math.min(100000, Math.max(maxCalls, calls + 3000)) };
      }
    }
    // Move the existing record atomically: retain its ID, attachments and the order of all other messages.
    const updated = this.store.updateTask(id, () => proposed, 'user.message.promoted', { id: messageId, source: 'owner' });
    this.autopilot?.onUserMessage?.(id);
    let preempted = false;
    if (isRunning && this._activeTurnAbort.has(id)) {
      this._turnPreempted.add(id);
      preempted = true;
      try { this._activeTurnAbort.get(id)(); } catch {}
    }
    return { task: updated, queued: true, preempted, ...(!isRunning ? { start: true } : {}) };
  }
  removeQueuedMessage(id, messageId) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    this.crew.assertIdle(id);
    const task = this.getTask(id);
    if (![...(task.pendingMessages || []), ...(task.deferredMessages || [])].some(message => message.id === messageId)) throw fault('MESSAGE_NOT_PENDING', 'The message is no longer queued. It may already have been applied.');
    return this.store.updateTask(id, current => ({ ...current, pendingMessages: (current.pendingMessages || []).filter(message => message.id !== messageId), deferredMessages: (current.deferredMessages || []).filter(message => message.id !== messageId) }), 'user.message.removed', { id: messageId, source: 'owner' });
  }
  updateQueuedMessage(id, { messageId, message, expectedMessage, direction }) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    this.crew.assertIdle(id);
    const task = this.getTask(id);
    const field = ['pendingMessages', 'deferredMessages'].find(key => task[key]?.some(item => item.id === messageId));
    if (!field) throw fault('MESSAGE_NOT_PENDING', 'This message has already left the queue.');
    const queue = structuredClone(task[field]), index = queue.findIndex(item => item.id === messageId);
    if (queue[index].message !== expectedMessage) throw fault('MESSAGE_STALE', 'This queued message changed. Reopen it before editing.');
    if (message !== undefined) { validateMessage(message, messageId); queue[index].message = message; }
    if (direction !== undefined) {
      if (![-1, 1].includes(direction)) throw fault('INVALID_MESSAGE', 'Choose an adjacent queue position.');
      const target = index + direction;
      if (target >= 0 && target < queue.length) [queue[index], queue[target]] = [queue[target], queue[index]];
    }
    const proposed = { ...task, [field]: queue };
    checkMessageLimit([...(task.followups || []), ...(proposed.pendingMessages || []), ...(proposed.deferredMessages || [])]);
    return this.store.updateTask(id, () => proposed, 'user.message.updated', { id: messageId, message, direction, source: 'owner' });
  }
  updateGeneration(id, input) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(id);
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot change model parameters.');
    const generation = modelParameters(input);
    const ids = new Set([...task.providers, ...(task.answerRace?.models || [])]);
    for (const providerId of ids) parametersFor(this.selectedProvider(providerId, task.workspaceKind), generation);
    return this.store.updateTask(id, current => ({ ...current, generation }), 'generation.updated', { generation, source: 'owner' });
  }
  rewindConversation(id, { messageId, message, revision }) {
    const task = this._assertOwnerSettingsIdle(id);
    if (task.workspaceKind !== 'conversation') throw fault('INVALID_TASK', 'Conversation rewind is available in chats.');
    if (task.pendingMessages?.length || task.deferredMessages?.length) throw fault('PENDING_MESSAGES', 'Finish or remove queued messages before rewinding.');
    if (revision !== (task.conversationRevision || 0)) throw fault('MESSAGE_STALE', 'This conversation changed. Reopen the message.');
    const original = messageId === 'objective';
    const index = (task.followups || []).findIndex(item => item.id === messageId);
    if (!original && index < 0) throw fault('INVALID_MESSAGE', 'This message is not in the current conversation.');
    if (typeof message !== 'string' || !message.trim() || message.length > messageCharLimit(message, 250000)) throw fault('INVALID_MESSAGE', 'Enter a nonempty message within the character limit.');
    const events = this.getEvents(id);
    const anchor = original ? null : events.findLast(event => (event.type === 'user.message' && event.data.id === messageId) || (event.type === 'user.messages.applied' && event.data.ids.includes(messageId)) || (event.type === 'conversation.rewound' && event.data.messageId === messageId));
    if (!original && !anchor) throw fault('INVALID_MESSAGE', 'The message checkpoint is unavailable.');
    const start = original ? 1 : anchor.seq;
    const contractVersion = task.contractVersion + 1;
    this._recordHyperTunerSignal(id, 'user_regenerate');
    const followups = original ? [] : task.followups.slice(0, index + 1).map((item, i) => {
      if (i !== index) return item;
      const { originalMessage: _dropped, ...rest } = item;
      const ts = rest.createdAt || anchor?.time || new Date().toISOString();
      return { ...rest, message, createdAt: ts, appliedAt: rest.appliedAt || ts, contractVersion };
    });
    return this.store.updateTask(id, current => {
      const ensured = this._ensureLiveProviderTask(current);
      return { ...ensured, objective: original ? message : ensured.objective, followups,
        // The edited message is new text, so it is read for memories again.
        ...(ensured.learnedThrough ? { learnedThrough: { ...ensured.learnedThrough, messages: Math.min(ensured.learnedThrough.messages, original ? 0 : index + 1) } } : {}),
        historyExclusions: [...(ensured.historyExclusions || []), [start, ensured.eventSeq]], conversationRevision: revision + 1,
        status: 'paused', epoch: ensured.epoch + 1, contractVersion, verification: null, workingSummary: null, completionKind: null, replyOutcome: null, completedAt: null,
        pendingApproval: null, approvedOnceCall: null, recentToolCalls: [],
        blocker: null, strategy: 'continue', recoveries: 0, totalRecoveries: (ensured.totalRecoveries || 0) + (ensured.recoveries || 0), stallTurns: 0, stallSignature: null, lastIncident: null,
        providerId: ensured.providers[0], providerIndex: 0, routing: { primaryId: ensured.providers[0], cooldowns: {}, primaryReturnUsed: false, contributions: {} },
        codeIntent: null, acceptance: { mode: 'owner', contractVersion }
      };
    }, 'conversation.rewound', { messageId, message, previousObjective: task.objective, previousFollowups: task.followups || [], source: 'owner', filesRestored: false });
  }
  _ensureLiveProviderTask(task) {
    const privacy = this.getPrivacy().settings;
    const existingProvider = task.providerId ? this.selectedProvider(task.providerId, task.workspaceKind) : null;
    if (existingProvider && existingProvider.available !== false && !existingProvider.closed && checkProviderPrivacyAllowed(existingProvider, privacy).allowed) return task;
    const filtered = this._privacyFilteredProviders();
    const liveIds = [];
    for (const [pid, p] of filtered.entries()) {
      if (!p || p.kind === 'scripted' || p.available === false || p.closed) continue;
      liveIds.push(pid);
    }
    if (!liveIds.length) return task;
    const nextRoute = liveIds.slice(0, 4);
    return {
      ...task,
      providers: nextRoute,
      providerId: nextRoute[0],
      providerIndex: 0,
      routing: { primaryId: nextRoute[0], cooldowns: {}, primaryReturnUsed: false, contributions: {} },
    };
  }
  async addMessage(id, message, messageId, attachments, opts = {}) {
    const assertIdle = task => {
      if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
      this.crew.assertIdle(id);
      if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
      if (active.has(task.status)) throw fault('TASK_ACTIVE', 'Pause the task before sending a follow-up.');
      if (this.runs.has(id) || this.broker.locks.has(id)) throw fault('RUN_DRAINING', 'Previous work is still settling; retry the follow-up shortly.');
      if (task.pendingMessages?.length) throw fault('PENDING_MESSAGES', 'Resume or remove queued instructions before adding an immediate follow-up.');
      if (!['queued', 'paused', 'blocked', 'waiting_input', 'paused_budget', 'failed', 'completed'].includes(task.status)) throw fault('TASK_TERMINAL', 'This task cannot receive a follow-up.');
      if (this.getOperations(id).some(operation => !['succeeded', 'failed'].includes(operation.status))) throw fault('OUTCOME_UNKNOWN', 'Reconcile unresolved operations before changing the task requirements.');
      for (const other of this.store.listTaskSummaries()) {
        if (other.id === id) continue;
        const overlaps = other.workspace === task.workspace || other.workspace.startsWith(task.workspace + sep) || task.workspace.startsWith(other.workspace + sep);
        const steppedAside = task.editorSession && other.editorSession && editorChatAtRest(other.status, other.pendingApproval);
        if (overlaps && ((!terminal.has(other.status) && !steppedAside) || this.getOperations(other.id).some(operation => !['succeeded', 'failed'].includes(operation.status)))) throw fault('WORKSPACE_BUSY', 'Another unfinished task owns this workspace or an overlapping directory.');
      }
    };
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    await this._reconcileIdleOperations(id);
    const task = this.getTask(id);
    assertIdle(task);
    validateMessage(message, messageId);
    const validAttachments = validateAttachments(attachments);
    const validAttachmentsHash = attachmentsDigest(validAttachments);
    const fromAutopilot = Boolean(opts?.fromAutopilot);
    const followup = {
      id: messageId || randomUUID(),
      message,
      createdAt: new Date().toISOString(),
      contractVersion: (task.contractVersion || 1) + 1,
      ...(validAttachmentsHash ? { attachmentsHash: validAttachmentsHash } : {}),
      ...(fromAutopilot ? { source: 'autopilot' } : {}),
    };
    let followups = [...(task.followups || []), followup];
    // For multi-hour Autopilot sessions, roll older synthetic autopilot follow-ups IN PLACE
    // (preserving exact chronological order of interleaved human + autopilot messages, and never counting
    // `source === 'import'` entries toward the 20-followup cap).
    if (fromAutopilot) {
      // Keep at most 8 autopilot turns (drop oldest autopilot entries in place)
      while (followups.filter(f => f?.source === 'autopilot').length > 8) {
        const idx = followups.findIndex(f => f?.source === 'autopilot');
        if (idx >= 0) followups.splice(idx, 1); else break;
      }
      // Enforce <= 20 active (non-import) follow-ups in place: drop oldest autopilot first, then oldest non-import human entry
      while (followups.filter(f => f?.source !== 'import').length > 20) {
        let idx = followups.findIndex((f, i) => f?.source === 'autopilot' && i < followups.length - 1);
        if (idx < 0) idx = followups.findIndex((f, i) => f?.source !== 'import' && i < followups.length - 1);
        if (idx >= 0) followups.splice(idx, 1); else break;
      }
      // Guard byte budget for autopilot follow-ups in place
      while (followups.filter(f => f?.source === 'autopilot').length > 1 && Buffer.byteLength(JSON.stringify(followups.filter(f => f?.source !== 'import'))) > 14 * 1024) {
        const dropIdx = followups.findIndex((f, i) => f?.source === 'autopilot' && i < followups.length - 1);
        if (dropIdx >= 0) followups.splice(dropIdx, 1);
        else break;
      }
    }
    checkMessageLimit(followups);
    const pendingRoute = this._resolvePendingProviders(task);
    const baseTask = this._ensureLiveProviderTask(this._withProviderRoute(task, pendingRoute));
    const curMaxCalls = Number(baseTask.policy?.maxCalls || 0);
    const curCallsUsed = Number(task.calls || 0);
    // Only grant automatic +3000 continuation headroom on default-budget manual follow-ups;
    // preserve owner-selected hard limits (explicitMaxCalls) unless explicitly increased.
    const bumpedPolicy = !fromAutopilot && !task.fixtureId && !baseTask.policy?.explicitMaxCalls && curMaxCalls < 100000 && (curMaxCalls - curCallsUsed) < 3000
      ? { ...(baseTask.policy || defaultPolicy), maxCalls: Math.min(100000, Math.max(curMaxCalls, curCallsUsed + 3000)) }
      : baseTask.policy;
    let proposed = {
      ...withFollowups(baseTask, followups),
      lastMessageAt: new Date().toISOString(),
      policy: bumpedPolicy,
      pendingApproval: null,
      blocker: null,
      attachments: validAttachments,
      epoch: task.epoch + 1,
      status: 'queued',
    };
    const snapshot = await taskSnapshot(task.workspace);
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    // Reject a contract that cannot fit before persisting or dispatching it (auto-compacting long histories first!).
    const followupProvider = this.selectedProvider(proposed.providerId, proposed.workspaceKind);
    if (!followupProvider) throw fault('PROVIDER_UNAVAILABLE', 'Connect at least one live model in Settings → Models to continue this conversation.');
    assertClipSupport(validAttachments, followupProvider, proposed.answerRace);
    const validateFollowupCtx = cand => this._buildDispatchContext(id, { task: { ...cand, status: 'running', epoch: cand.epoch + 1, version: task.version + 2, eventSeq: task.eventSeq + 2 }, snapshot, provider: followupProvider });
    try {
      validateFollowupCtx(proposed);
    } catch (ctxErr) {
      if (ctxErr?.code === 'CONTEXT_LIMIT' && !task.fixtureId) {
        const compacted = await this._compactHybrid(id, task, snapshot, 'followup_context_recovery', { allowSemantic: false, provider: followupProvider });
        if (compacted?.workingSummary) {
          proposed = { ...proposed, workingSummary: compacted.workingSummary };
          validateFollowupCtx(proposed);
        } else {
          throw ctxErr;
        }
      } else {
        throw ctxErr;
      }
    }
    const updated = this.store.updateTask(id, current => {
      assertIdle(current);
      if (current.version !== task.version || current.epoch !== task.epoch || current.eventSeq !== task.eventSeq) throw fault('MESSAGE_STALE', 'Task changed while preparing the follow-up. Review its current state and submit again.');
      return proposed;
    }, 'user.message', { ...followup, source: fromAutopilot ? 'autopilot' : 'owner' });
    if (!fromAutopilot && this.autopilot?.onUserMessage) {
      this.autopilot.onUserMessage(id);
      return this.getTask(id);
    }
    return updated;
  }
  setAnswerRace(id, value) {
    const task=this._assertOwnerSettingsIdle(id);
    if (task.workspaceKind !== 'conversation') throw fault('INVALID_TASK','Smart Router compares written answers in a chat.');
    const answerRace=validateAnswerRace(value,this.catalog,task.workspaceKind,this.providers);
    for (const id of answerRace?.models || []) parametersFor(this.selectedProvider(id, task.workspaceKind), task.generation);
    return this.store.updateTask(id,current=>{current.answerRace=answerRace;return current;},'race.configured',{answerRace});
  }
  setProviders(id, providerIds) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    this.crew.assertIdle(id);
    const task = this.getTask(id);
    const isActive = active.has(task.status) || this.runs.has(id);
    if (!isActive && this.broker.locks.has(id)) throw fault('RUN_DRAINING', 'Workspace work is still settling; retry provider selection shortly.');
    const answered = task.workspaceKind === 'conversation' && task.status === 'completed' && ['answered', 'imported'].includes(task.completionKind);
    const completedCoding = task.status === 'completed' && !answered;
    if (!isActive && !answered && !completedCoding && !['queued', 'paused', 'blocked', 'waiting_input', 'paused_budget', 'failed'].includes(task.status)) throw fault('TASK_TERMINAL', 'Providers can only change on an unfinished, idle task or a completed conversation.');
    this.validateCatalogRoute(providerIds, task.workspaceKind);
    if (!Array.isArray(providerIds) || providerIds.length < 1 || providerIds.length > 10 || providerIds.some(providerId => typeof providerId !== 'string' || !this.selectedProvider(providerId, task.workspaceKind))) throw fault('INVALID_PROVIDER', 'Select 1–10 configured provider IDs.');
    if (task.workspaceKind === 'conversation' && providerIds.some(providerId => { const provider = this.selectedProvider(providerId, task.workspaceKind); return !provider.kind || provider.kind === 'scripted' || provider.available === false; })) throw fault('LIVE_PROVIDER_REQUIRED', 'Conversations require configured live models.');
    const selected = [...new Set(providerIds)];
    const selectedProviders = selected.map(pid => this.selectedProvider(pid, task.workspaceKind)).filter(Boolean);
    const sanitizedGen = sanitizeParametersForProviders(selectedProviders, task.generation || {});
    if (isActive || completedCoding) {
      const sameAsCurrent = selected[0] === task.providerId
        && Array.isArray(task.providers)
        && selected.length === task.providers.length
        && selected.every((pid, idx) => pid === task.providers[idx]);
      return this.store.updateTask(id, current => {
        if (sameAsCurrent || current.pendingProviders?.[0] !== selected[0]) current.pendingEffort = null;
        current.pendingProviders = sameAsCurrent ? null : selected;
        return current;
      }, 'providers.queued', sameAsCurrent
        ? { from: task.providers, to: null, providerId: task.providerId, cleared: true, source: 'owner' }
        : { from: task.providers, to: selected, providerId: selected[0], ...(sanitizedGen.deactivated.length ? { deactivatedParameters: sanitizedGen.deactivated } : {}), source: 'owner' });
    }
    return this.store.updateTask(id, current => {
      const next = this._withProviderRoute(current, selected, sanitizedGen.generation);
      next.epoch += 1; next.blocker = null;
      next.status = answered ? 'completed' : current.status === 'queued' ? 'queued' : 'paused';
      return next;
    }, 'providers.updated', { from: task.providers, to: selected, providerId: selected[0], ...(sanitizedGen.deactivated.length ? { deactivatedParameters: sanitizedGen.deactivated } : {}), source: 'owner' });
  }
  async accept(id, expectedSnapshotHash) {
    this.crew.assertIdle(id);
    if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    const task = this.getTask(id);
    if (task.pendingMessages?.length || task.deferredMessages?.length) throw fault('PENDING_MESSAGES', 'Resume or remove queued instructions before accepting the result.');
    if (active.has(task.status) || this.runs.has(id) || this.broker.locks.has(id)) throw fault('TASK_ACTIVE', 'Pause and settle the task before accepting it.');
    if (task.status === 'cancelled' || task.status === 'completed') return task;
    const snapshot = await taskSnapshot(task.workspace);
    if (expectedSnapshotHash !== undefined && snapshot.snapshotHash !== expectedSnapshotHash) {
      throw fault('ACCEPTANCE_STALE', 'Files changed since review. Review the latest changes before accepting.');
    }
    this.crew.assertIdle(id);
    const current = this.getTask(id);
    if (active.has(current.status) || this.runs.has(id) || this.broker.locks.has(id)) throw fault('TASK_ACTIVE', 'Task started while acceptance was capturing its snapshot; pause and settle it first.');
    if (current.version !== task.version || current.epoch !== task.epoch || current.status !== task.status) throw fault('ACCEPTANCE_STALE', 'Task changed while acceptance was capturing its snapshot; review its current state and retry.');
    return this.store.updateTask(id, current => { current.status = 'completed'; current.completionKind = 'user_accepted'; current.acceptedSnapshotHash = snapshot.snapshotHash; current.completedAt = new Date().toISOString(); current.todos = reconcileTodosForStatus(current.todos, 'completed'); return current; }, 'task.completed', { completionKind: 'user_accepted', snapshotHash: snapshot.snapshotHash, independentVerification: task.verification?.status || 'unknown' });
  }
  clearTodos(id) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closing.');
    this.getTask(id);
    const summary = { count: 0, done: 0, inProgress: 0, pending: 0, items: [] };
    return this.store.updateTask(id, current => { current.todos = []; return current; }, 'task.todo', summary);
  }
  listScheduledJobs() { return this.cron.listJobs(); }
  getScheduledJob(id) { return this.cron.getJob(id); }
  getScheduledRuns(id, limit = 25) { return this.cron.getRuns(id, limit); }
  getSchedulesSummary() { return this.cron.summary(); }
  previewSchedule(input) { return validateScheduleInput(input); }
  createScheduledJob(input) { return this.cron.createJob(input); }
  updateScheduledJob(id, patch) { return this.cron.updateJob(id, patch); }
  pauseScheduledJob(id, patch = {}) {
    const job = this.cron.updateJob(id, { ...patch, enabled: false });
    for (const run of this.cron.getRuns(id, 200)) {
      if (run.status !== 'running') continue;
      // Persist the fence before touching the task: creation may still be awaiting
      // an import or provider. Re-enabling the schedule cannot revive this run.
      this.store.putScheduledRun({ ...run, pauseRequested: true });
      if (run.taskId) this.pause(run.taskId);
    }
    return job;
  }
  deleteScheduledJob(id) { return this.cron.deleteJob(id); }
  getScheduledJobPlist(id) {
    const job = this.cron.getJob(id);
    const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url));
    return renderLaunchdPlist(job, { nodePath: process.execPath, cliPath, dataDir: this.store.dataDir });
  }
  async runScheduledJobNow(id, { wait = false, respectEnabled = false } = {}) {
    const dispatched = this.cron.triggerNow(id, { respectEnabled });
    if (dispatched.skipped) {
      return { skipped: true, reason: dispatched.reason, run: null, job: this.cron.getJob(id) };
    }
    const { run, promise } = dispatched;
    if (wait) {
      const finalRun = await promise;
      let job = null;
      try { job = this.cron.getJob(id); } catch {}
      return { run: finalRun, job };
    }
    promise.catch(() => {});
    return { run, job: this.cron.getJob(id) };
  }
  async _executeScheduledJob(job, run) {
    if (this.closed) return { status: 'cancelled', error: 'Runtime is closing.' };
    const privacy = this.getPrivacy().settings;
    if (privacy.ephemeralSession === true) {
      return {
        status: 'blocked',
        error: privacy.localOnly
          ? 'Airgap Lockdown & Ephemeral / Burn Bag mode are active — scheduled persistent runs are paused.'
          : 'Ephemeral / Burn Bag mode is active — scheduled persistent runs are paused.',
      };
    }
    const filtered = this._privacyFilteredProviders();
    const isLive = p => p && p.kind && p.kind !== 'scripted' && p.available !== false && !p.closed;

    let selectedIds = Array.isArray(job.providerIds) ? job.providerIds.filter(Boolean) : [];
    if (job.mode !== 'godcode' && selectedIds.some(id => isCatalogModel(id))) {
      try { await this.catalog?.list?.(); } catch {}
    }
    if (selectedIds.length) {
      const eligible = selectedIds.filter(id => {
        if (isCatalogModel(id)) return job.mode !== 'godcode' && !privacy.localOnly && Boolean(this.catalog?.get?.(id));
        const p = filtered.get(id);
        return isLive(p);
      });
      if (!eligible.length) {
        const hadRaw = selectedIds.some(id => isLive(this.providers.get(id)));
        const reason = privacy.localOnly
          ? 'Airgap Lockdown blocked scheduled cloud model. Assign a local model or relax Lockdown mode.'
          : (privacy.strictZdr && hadRaw)
            ? 'Strict ZDR blocked the configured scheduled provider. Choose a verified ZDR or local model.'
            : (job.mode === 'godcode' && selectedIds.some(id => isCatalogModel(id)))
              ? 'GODCODƎ scheduled jobs require a connected provider (not a catalog-only model).'
              : 'Configured scheduled provider is currently unavailable or disabled.';
        return { status: 'blocked', error: reason };
      }
      selectedIds = eligible;
    } else {
      const liveFiltered = [...filtered.values()].filter(isLive);
      if (!liveFiltered.length) {
        return {
          status: 'blocked',
          error: privacy.localOnly
            ? 'Airgap Lockdown is active and no local model is configured for scheduled runs.'
            : privacy.strictZdr
              ? 'Strict ZDR is active and no verified ZDR or local model is configured for scheduled runs.'
              : 'No configured live model is available for scheduled runs.',
        };
      }
      try {
        const decision = routeUltraPlinian({
          objective: job.prompt,
          candidates: liveFiltered,
          learning: privacy.ephemeralSession ? null : this.getLearning(),
          settings: this.getRouterSettings(),
          privacy,
        });
        if (decision?.selectedId && isLive(filtered.get(decision.selectedId))) {
          selectedIds = [decision.selectedId];
        }
      } catch {}
      if (!selectedIds.length) selectedIds = [liveFiltered[0].id];
    }

    const resolveScheduleRules = preset => {
      if (preset === 'read_only') return [...READ_ONLY_SCHEDULE_RULES];
      if (Object.hasOwn(PERMISSION_PRESETS, preset)) return [...PERMISSION_PRESETS[preset]];
      // Fail closed for any unrecognized preset
      return [...PERMISSION_PRESETS.dontAsk];
    };
    const rawPreset = job.permissionPreset || 'safe';
    const effectivePreset = (privacy.localOnly && ['acceptEdits', 'permissive'].includes(rawPreset)) ? 'default' : rawPreset;
    const permissionRules = resolveScheduleRules(effectivePreset);
    const title = `[Cron] ${job.name}`.slice(0, 180);

    let task;
    if (job.mode === 'godcode') {
      if (!job.sourcePath) {
        return { status: 'failed', error: 'GODCODƎ scheduled job is missing a repository path.' };
      }
      task = await createImportedTask(this, this.store.dataDir, {
        title,
        objective: job.prompt,
        sourcePath: job.sourcePath,
        providerIds: selectedIds,
        effort: job.effort || 'medium',
        planMode: Boolean(job.planMode),
        permissionRules,
      });
    } else {
      task = await createConversationTask(this, this.store.dataDir, {
        title,
        objective: job.prompt,
        providerIds: selectedIds,
        effort: job.effort || 'medium',
        planMode: Boolean(job.planMode),
        permissionRules,
      });
    }

    this.store.updateTask(task.id, current => {
      current.scheduledJob = {
        id: job.id,
        name: job.name,
        runId: run.id,
        kind: job.kind,
        expression: job.expression,
        trigger: run.trigger,
      };
      return current;
    }, 'schedule.triggered', {
      jobId: job.id,
      jobName: job.name,
      runId: run.id,
      trigger: run.trigger,
      expression: job.expression,
    });

    const liveRun = this.store.listScheduledRuns(job.id, 200).find(r => r.id === run.id);
    if (!liveRun || liveRun.pauseRequested || this.closed) {
      this.pause(task.id);
      return { status: 'paused', taskId: task.id, summary: 'Paused before dispatch.' };
    }
    this.store.putScheduledRun({ ...liveRun, taskId: task.id });
    const finalTask = await this.run(task.id);
    const events = this.getRecentEvents(task.id, 30);
    const lastReply = [...events].reverse().find(e => e.type === 'model.response' && !e.data?.superseded && e.data?.response?.text);
    const summary = lastReply?.data?.response?.text ? String(lastReply.data.response.text).trim().slice(0, 400) : null;
    return {
      // Waiting for review is the normal end of a run. Waiting for an answer, a limit or the provider is not.
      status: turnFinished(finalTask) ? 'completed' : finalTask.status,
      taskId: finalTask.id,
      summary,
      error: finalTask.blocker?.message || null,
    };
  }
  async answerQuestion(id, { questionId, answers = [], skipped = false, resume = true } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    let task = this.getTask(id);
    if (!active.has(task.status) && this.runs.has(id)) {
      const draining = this.runs.get(id);
      if (draining?.promise) {
        await Promise.race([draining.promise.catch(() => {}), delay(2500).catch(() => {})]);
        if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
        task = this.getTask(id);
      }
    }
    const pending = task.pendingQuestion;
    if (!pending) {
      throw fault('NO_PENDING_QUESTION', 'This task has no pending clarifying question.');
    }
    if (pending.id !== questionId) {
      throw fault('QUESTION_MISMATCH', 'This clarifying question is no longer active. Refresh and try again.');
    }
    const normalizedAnswers = normalizeQuestionAnswers(pending.questions, answers, skipped);
    const result = {
      ok: true,
      questionId: pending.id,
      answered: !skipped,
      skipped: Boolean(skipped),
      answers: normalizedAnswers,
    };
    const opId = pending.operationId || `${id}:${pending.callId}`;
    const existingOp = this.getOperations(id).find(op => op.id === opId);
    const nowIso = new Date().toISOString();
    const updated = this.store.transaction(() => {
      this.store.putOperation({
        id: opId,
        taskId: id,
        callId: pending.callId,
        name: 'ui.ask',
        args: existingOp?.args || { questions: pending.questions },
        argsHash: existingOp?.argsHash || sha256(stableJson({ questions: pending.questions })),
        epoch: existingOp?.epoch ?? task.epoch,
        status: 'succeeded',
        result,
        createdAt: existingOp?.createdAt || pending.createdAt || nowIso,
        updatedAt: nowIso,
      }, 'tool.completed', { operationId: opId, callId: pending.callId, name: 'ui.ask', status: 'succeeded', result });

      return this.store.updateTask(id, current => {
        current.pendingQuestion = null;
        if (current.blocker?.code === 'QUESTION_PENDING') current.blocker = null;
        if (resume && current.status === 'waiting_input') {
          current.status = 'queued';
          current.epoch += 1;
        }
        return current;
      }, 'question.answered', { questionId: pending.id, skipped: Boolean(skipped), answers: normalizedAnswers });
    });
    this._emitStream(id, { type: 'question.answered', questionId: pending.id, skipped: Boolean(skipped), answers: normalizedAnswers });
    return { task: updated, answers: normalizedAnswers, resumed: Boolean(resume && updated.status === 'queued') };
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this._privacyController.abort();
    this.cron?.stop();
    if (this._overwatchTimer) { clearInterval(this._overwatchTimer); this._overwatchTimer = null; }
    for (const ctrl of [...this._bgSweepControllers]) {
      try { ctrl.abort(); } catch {}
    }
    this._bgSweepControllers.clear();
    this.closePromise = (async () => {
      try {
        await this.nativeSessions.close();
        await this.crew.close();
        for (const id of [...this._sidecars.keys(), ...this._vizAborts.keys()]) this._abortTaskSidecars(id);
        for (const id of new Set([...this._subagentSessions.keys(), ...[...this._subagentSpawns.values()].map(spawn => spawn.taskId)])) await this._cleanupTaskSubagents(id).catch(() => {});
        for (const id of this.runs.keys()) this.pause(id);
        await Promise.race([
          Promise.allSettled([...this.runs.values()].map(entry => entry.promise)),
          new Promise(r => setTimeout(r, 3000).unref?.()),
        ]);
        this.timers?.clearAll();
        await this.broker.close();
        const allSidecarPromises = [...this._sidecars.values()].flatMap(set => [...set].map(e => e.promise).filter(Boolean));
        if (allSidecarPromises.length) await Promise.allSettled(allSidecarPromises);
        await this.cron?.close();
        await Promise.allSettled([...this.sourceChanges.jobs.values()].map(entry => entry.promise));
        if (this._startupReconcile) await Promise.allSettled([this._startupReconcile]);
        if (this._idleReconciles?.size) await Promise.allSettled([...this._idleReconciles.values()]);
        await Promise.allSettled([...this.broker.locks.values()]);
        const providers = [...new Set(this.providers.values())].filter(provider => typeof provider?.close === 'function');
        const results = await Promise.allSettled(providers.map(provider => Promise.resolve().then(() => provider.close())));
        const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Provider cleanup failed while closing the runtime.');
      } finally { this.store.close(); }
    })();
    return this.closePromise;
  }
}
