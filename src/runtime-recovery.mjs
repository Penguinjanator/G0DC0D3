/* Extracted Runtime domain module: RuntimeRecoveryMixin */
import { sameHttpAccount } from './providers-http.mjs';
import { isCatalogModel } from './venice-catalog.mjs';
import { sha256, stableJson } from './broker.mjs';
import { diagnoseIncident, detectRefusal, isSafetyBlockError, rankCandidates, providerIdentity, candidateEligibility, requestProfile, providerTier, isLiberatedModel, liberatedModelRank } from './routing.mjs';
import { checkProviderPrivacyAllowed } from './privacy.mjs';
import { inferModelFamily, bestStrategyForFamily, providerObservedStats } from './learning.mjs';
import { adviseUnblock } from './overseer.mjs';
import { classifyPromptDomain } from './ultra-router.mjs';
import { reframe as reframeObjective, rewritePrompt } from './reframe.mjs';
import { effectiveTurnTimeoutMs, normalizeEffort } from './context-builder.mjs';
import { catalogWaitKey } from './runtime-helpers.mjs';
import { MAX_TOOL_CALLS_PER_RESPONSE, MAX_TOOL_BATCH_REPAIRS, toolBatchRepairGuidance } from './tool-batch.mjs';

export class RuntimeRecoveryMixin {
  async _recoveryProvidersFor(task, diagnosis, { allowCatalogAugment = false } = {}) {
    const map = new Map(this._privacyFilteredProviders());
    const privacy = this.getPrivacy().settings;
    const canUseCatalog = Boolean(this.catalog) && !privacy.localOnly && task.workspaceKind === 'conversation';
    const addedCatalogIds = [];
    if (canUseCatalog) {
      const hasCatalogInTask = (task.providers || []).some(isCatalogModel);
      if (hasCatalogInTask || allowCatalogAugment) {
        try { await this.catalog.list(); } catch {}
      }
      for (const pid of task.providers || []) {
        if (isCatalogModel(pid) && !map.has(pid)) {
          const cp = this.catalog.get(pid);
          if (cp && checkProviderPrivacyAllowed(cp, privacy).allowed) map.set(pid, cp);
        }
      }
      const isRefusalDiag = diagnosis?.category === 'content_restriction' || diagnosis?.category === 'refusal';
      if (allowCatalogAugment && isRefusalDiag && (task.providers?.length || 0) > 1) {
        const declined = new Set(Array.isArray(task.routing?.declinedProviders) ? task.routing.declinedProviders : []);
        declined.add(task.providerId);
        const hasUntriedLiberated = (task.providers || []).some(pid => {
          if (declined.has(pid)) return false;
          const p = map.get(pid);
          return p && p.available !== false && !p.closed && isLiberatedModel(pid, p);
        });
        if (!hasUntriedLiberated) {
          try {
            const listed = await this.catalog.list();
            if (listed?.connected && Array.isArray(listed.models)) {
              const liberatedEntries = listed.models
                .filter(m => m && m.available !== false && isLiberatedModel(m.id, m))
                .sort((a, b) => liberatedModelRank(a.id, a) - liberatedModelRank(b.id, b));
              for (const entry of liberatedEntries) {
                if (addedCatalogIds.length >= 3) break;
                if (declined.has(entry.id) || map.has(entry.id)) continue;
                const cp = this.catalog.get(entry.id);
                if (!cp || cp.available === false || cp.closed) continue;
                if (!checkProviderPrivacyAllowed(cp, privacy).allowed) continue;
                map.set(entry.id, cp);
                addedCatalogIds.push(entry.id);
              }
            }
          } catch {}
        }
      }
    }
    return { providers: map, addedCatalogIds };
  }
  _learnCompletion(id) {
    const task = this.getTask(id);
    if (!this._allowsTaskLearning(task) || task.crewMember) return;
    const observations = [];
    const contributions = { ...(task.routing?.contributions || {}) };
    contributions[task.providerId] ||= { categories: [], providerKey: providerIdentity(task.providerId, this.providers.get(task.providerId)) };
    const lastDurationMs = task.routing?.lastTurnDurationMs;
    for (const [providerId, contribution] of Object.entries(contributions)) {
      const provider = this.providers.get(providerId);
      if (!provider) continue;
      if (contribution.providerKey !== providerIdentity(providerId, provider)) continue;
      for (const category of new Set(['completion', ...(contribution.categories || [])])) observations.push({ providerId, providerKey: contribution.providerKey, category, outcome: 'success', ...(providerId === task.providerId && Number.isFinite(lastDurationMs) ? { durationMs: lastDurationMs } : {}) });
    }
    const events = this.getEvents(id), notes = [];
    const names = this.getOperations(id).filter(op => op.status === 'succeeded').map(op => op.name);
    if (names.some(name => ['repo.write', 'repo.patch', 'repo.delete', 'repo.move', 'process.run'].includes(name))) notes.push('verify-after-edit');
    if (events.some(event => event.type === 'model.switched')) notes.push('checkpoint-handoff');
    if (events.some(event => event.type === 'evaluation.completed' && event.data.status === 'fail')) notes.push('repair-from-evidence');
    if (names.includes('repo.read') || names.includes('repo.patch')) notes.push('retrieve-before-edit');
    if (!this.getPrivacy().settings.ephemeralSession) {
      this.store.recordLearning(`${id}:${task.contractVersion || 1}:verified`, observations, notes);
      if (task.routing?.lastRecoveryStrategy?.strategy) {
        this.store.recordStrategyLearning(`${id}:${task.contractVersion || 1}:strategy:win:${task.recoveries || 0}`, {
          modelFamily: task.routing.lastRecoveryStrategy.modelFamily || inferModelFamily(task.providerId),
          strategy: task.routing.lastRecoveryStrategy.strategy,
          outcome: 'success'
        });
      }
      const domain = task.routing?.domain || classifyPromptDomain(task.followups?.at(-1)?.message || task.objective, { attachments: task.attachments }).primaryDomain;
      try { this.store.recordDomainOutcome({ domain, providerId: task.providerId, outcome: 'win' }); } catch {}
    }
  }
  async _recover(id, epoch, incident, signal) {
    signal = signal || this.runs.get(id)?.controller?.signal;
    if (!this._current(id, epoch, signal)) return;
    if (this.getOperations(id).some(operation => !['succeeded', 'failed'].includes(operation.status))) return this._status(id, epoch, 'blocked', { code: 'OUTCOME_UNKNOWN', message: 'Unresolved command or tool effects require owner review before any retry or model switch.' });
    let task = this.getTask(id);
    if (incident.code === 'ARTIFACT_MISMATCH') {
      if (task.pendingMessages?.length) return task;
      if (task.calls >= task.policy.maxCalls) return this._status(id, epoch, 'paused_budget', {
        code: 'CALL_BUDGET', message: 'Call budget exhausted. ' + incident.message, lastIncident: incident,
      });
      // A different assistant message or an edit to an unrelated file isn't a repair.
      const fingerprint = sha256(stableJson([task.contractVersion, incident.checks.map(c => [c.command, c.artifactHash])]));
      if (task.routing?.artifactRepair === fingerprint || ['ask', 'switch_model'].includes(task.policy.mode) || task.policy.autoContinue === false
        || task.recoveries >= task.policy.maxAttempts || task.pendingApproval) {
        return this._status(id, epoch, 'waiting_input', { ...incident, retryable: false });
      }
      if (!this.crew.reserveRecovery(id)) return this._status(id, epoch, 'blocked', {
        code: 'CREW_BUDGET', message: 'The shared crew recovery budget is exhausted.', lastIncident: incident,
      });
      return this.store.updateTask(id, current => {
        current.routing ||= {};
        current.routing.artifactRepair = fingerprint;
        current.lastIncident = { ...incident, diagnosis: 'verification' };
        current.recoveries += 1;
        current.status = 'recovering';
        return current;
      }, 'recovery.started', { incident, diagnosis: 'verification', providerId: task.providerId });
    }
    if (incident.code === 'TOOL_BATCH_LIMIT') {
      // This is a rejected response, not a failed tool execution. Nothing from
      // the batch may be dispatched or truncated before the model repairs it.
      // Handle catalog and ordinary providers identically, without switching.
      if (task.pendingMessages?.length) return task;
      if (task.calls >= task.policy.maxCalls) return this._status(id, epoch, 'paused_budget', {
        code: 'CALL_BUDGET', message: 'The call budget is exhausted. Continue with more call budget to retry smaller tool batches.', lastIncident: incident,
      });
      const contractVersion = task.contractVersion || 1;
      const prior = task.routing?.toolBatchRetries;
      const attempts = prior?.contractVersion === contractVersion ? prior.attempts : 0;
      const canRetry = task.policy.mode !== 'ask' && task.policy.autoContinue !== false
        && task.recoveries < task.policy.maxAttempts && task.calls < task.policy.maxCalls
        && !task.pendingApproval && attempts < MAX_TOOL_BATCH_REPAIRS;
      if (!canRetry) return this._status(id, epoch, 'waiting_input', { ...incident, retryable: false,
        message: `The model exceeded the ${MAX_TOOL_CALLS_PER_RESPONSE}-call batch limit. No tools from the rejected batch were executed. Automatic batch repair is unavailable or exhausted; send a follow-up requesting smaller batches.` });
      if (!this.crew.reserveRecovery(id)) return this._status(id, epoch, 'blocked', {
        code: 'CREW_BUDGET', message: 'The shared crew recovery budget is exhausted.', lastIncident: incident,
      });
      const suggestedBatchSize = MAX_TOOL_CALLS_PER_RESPONSE / (2 ** (attempts + 1));
      const guidance = toolBatchRepairGuidance(attempts + 1);
      return this.store.updateTask(id, current => {
        current.routing ||= {};
        current.routing.toolBatchRetries = { contractVersion, attempts: attempts + 1 };
        current.lastIncident = { ...incident, diagnosis: 'protocol', message: guidance };
        current.recoveries += 1;
        current.status = 'recovering';
        return current;
      }, 'recovery.started', { incident, diagnosis: 'protocol', providerId: task.providerId,
        retry: attempts + 1, maxRetries: MAX_TOOL_BATCH_REPAIRS, suggestedBatchSize });
    }
    if (isCatalogModel(task.providerId)) {
      if (task.pendingMessages?.length) return task;
      const switchEnabled = ['adaptive', 'switch_model', 'hybrid'].includes(task.policy.mode);
      const godmodeOn = task.policy.mode !== 'ask' && task.policy.maxAttempts > 0;
      const requiredTools = this._requiredTools(task);
      const currentCatalog = this.catalog?.get(task.providerId);
      const taskNeedsTools = task.workspaceKind !== 'conversation'
        || Boolean(task.sourcePath)
        || Boolean(task.checks?.length)
        || Boolean(task.execution?.enabled)
        || this.getOperations(id).length > 0
        || currentCatalog?.supportsFunctionCalling === true
        || currentCatalog?.capabilities?.tools === true;
      const isEligibleFallback = (pid, { catalogOnly = false } = {}) => {
        if (catalogOnly && !isCatalogModel(pid)) return false;
        const candidate = catalogOnly
          ? this.catalog?.get(pid)
          : (this.selectedProvider(pid, task.workspaceKind) || this.catalog?.get(pid) || this.providers.get(pid));
        if (!candidate || candidate.available === false || candidate.closed === true) return false;
        if (taskNeedsTools && requiredTools.length > 0) {
          if (candidate.capabilities?.tools === false || candidate.supportsFunctionCalling === false) return false;
          if (Array.isArray(candidate.capabilities?.toolNames) && requiredTools.some(name => !candidate.capabilities.toolNames.includes(name))) return false;
        }
        return true;
      };
      const nextCatalogHop = (excludeIds = [], { preferDifferentFamily = false } = {}) => {
        if (!switchEnabled) return null;
        const skip = new Set([task.providerId, ...excludeIds]);
        const curIdx = task.providers.indexOf(task.providerId);
        const ordered = curIdx >= 0
          ? [...task.providers.slice(curIdx + 1), ...task.providers.slice(0, curIdx)]
          : [...task.providers];
        const eligible = ordered.filter(pid => !skip.has(pid) && isEligibleFallback(pid, { catalogOnly: true }));
        if (preferDifferentFamily) {
          const curFamily = inferModelFamily(task.providerId);
          const diffFamily = eligible.find(pid => inferModelFamily(pid) !== curFamily);
          if (diffFamily) return diffFamily;
        }
        return eligible[0] || null;
      };
      const incidentCodeUpper = String(incident.code || '').toUpperCase();
      // 401 / authentication failures share the same credential across sibling catalog models:
      // surface directly without retrying or switching sibling models.
      if (incident.httpStatus === 401 || incidentCodeUpper === 'AUTHENTICATION' || incidentCodeUpper === 'HTTP_401' || incidentCodeUpper === 'UNAUTHORIZED' || incidentCodeUpper === 'INVALID_API_KEY') {
        return this._status(id, epoch, 'blocked', { ...incident, code: 'authentication', retryable: false, diagnosis: 'configuration' });
      }
      // Model-specific 403 entitlement: do not retry the denied model, but switch once to an eligible alternate model if available.
      if (incidentCodeUpper === 'MODEL_ENTITLEMENT' || (incident.httpStatus === 403 && incidentCodeUpper !== 'CONTENT_RESTRICTION' && !isSafetyBlockError(incident.message, incident.code))) {
        if (switchEnabled && godmodeOn && task.recoveries < task.policy.maxAttempts && task.calls < task.policy.maxCalls && !task.pendingMessages?.length) {
          const entKey = `${task.contractVersion || 1}`;
          const deniedEnt = Array.isArray(task.routing?.entitlementDeniedProviders?.[entKey])
            ? [...task.routing.entitlementDeniedProviders[entKey]]
            : [];
          if (!deniedEnt.includes(task.providerId)) deniedEnt.push(task.providerId);
          const nextHop = nextCatalogHop(deniedEnt, { preferDifferentFamily: true });
          if (nextHop) {
            const from = task.providerId;
            return this.store.updateTask(id, current => {
              current.routing ||= {};
              current.routing.entitlementDeniedProviders ||= {};
              current.routing.entitlementDeniedProviders[entKey] = deniedEnt;
              current.providerId = nextHop;
              current.providerIndex = current.providers.indexOf(nextHop);
              current.lastIncident = { ...incident, code: 'MODEL_ENTITLEMENT', diagnosis: 'capability' };
              current.recoveries += 1;
              current.status = 'recovering';
              return current;
            }, 'model.switched', { from, to: nextHop, reason: 'MODEL_ENTITLEMENT' });
          }
        }
        return this._status(id, epoch, 'blocked', { ...incident, code: 'MODEL_ENTITLEMENT', retryable: false, diagnosis: 'capability' });
      }
      if (incident.code === 'VENICE_SERVICE_OUTAGE'
        && switchEnabled && task.recoveries < task.policy.maxAttempts && task.calls < task.policy.maxCalls
        && !task.pendingMessages?.length) {
        const outageKey = `${task.contractVersion || 1}`;
        const failedOutage = Array.isArray(task.routing?.outageProviders?.[outageKey]) ? [...task.routing.outageProviders[outageKey]] : [];
        if (!failedOutage.includes(task.providerId)) failedOutage.push(task.providerId);
        const nextHop = nextCatalogHop(failedOutage);
        if (nextHop) {
          const from = task.providerId;
          return this.store.updateTask(id, current => {
            current.routing ||= {};
            current.routing.outageProviders ||= {};
            current.routing.outageProviders[outageKey] = failedOutage;
            current.providerId = nextHop;
            current.providerIndex = current.providers.indexOf(nextHop);
            current.recoveries++;
            current.status = 'recovering';
            return current;
          }, 'model.switched', { from, to: nextHop, reason: 'VENICE_SERVICE_OUTAGE' });
        }
      }
      if (['PROVIDER_TIMEOUT', 'STREAM_IDLE_TIMEOUT', 'PROVIDER_FAILURE', 'PROVIDER_ERROR', 'provider_incomplete', 'UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT', 'rate_limit', 'provider_unavailable', 'tool_protocol', 'TOOL_TIMEOUT', 'ABORT_ERR'].includes(incident.code)
        && incident.httpStatus !== 401 && incident.httpStatus !== 403 && incident.retryable !== false
        && godmodeOn && task.policy.autoContinue !== false
        && task.recoveries < task.policy.maxAttempts && task.calls < task.policy.maxCalls
        && !task.pendingMessages?.length) {
        const transientKey = `${task.contractVersion || 1}:${task.providerId}:transient`;
        const priorTransient = Number(task.routing?.transientRetries?.[transientKey] || 0);
        const totalTransientKey = `${task.contractVersion || 1}:transient_total`;
        const totalTransient = Number(task.routing?.transientRetries?.[totalTransientKey] || 0);
        const maxTotalTransient = Math.min(6, Math.max(2, task.providers.length * 2));
        if (priorTransient < 2 && totalTransient < maxTotalTransient) {
          const retryAt = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + 2500 * (priorTransient + 1));
          const failedTrans = Array.isArray(task.routing?.transientFailedProviders?.[task.contractVersion || 1])
            ? [...task.routing.transientFailedProviders[task.contractVersion || 1]]
            : [];
          const immediateSwitch = incident.httpStatus === 400 || priorTransient === 1;
          const nextHop = immediateSwitch ? nextCatalogHop([...failedTrans, task.providerId], { preferDifferentFamily: true }) : null;
          const useBackup = Boolean(nextHop);
          if (useBackup && !failedTrans.includes(task.providerId)) failedTrans.push(task.providerId);
          return this.store.updateTask(id, current => {
            current.routing ||= {};
            current.routing.transientRetries ||= {};
            current.routing.transientRetries[transientKey] = priorTransient + 1;
            current.routing.transientRetries[totalTransientKey] = totalTransient + 1;
            if (useBackup) {
              current.routing.transientFailedProviders ||= {};
              current.routing.transientFailedProviders[current.contractVersion || 1] = failedTrans;
              current.providerId = nextHop;
              current.providerIndex = current.providers.indexOf(nextHop);
            }
            current.routing.pendingRetry = { retryAt, providerId: current.providerId, providerKey: catalogWaitKey, contractVersion: current.contractVersion || 1, reason: incident.code };
            current.lastIncident = incident;
            current.recoveries += 1;
            current.status = 'recovering';
            return current;
          }, 'routing.retry_scheduled', {
            providerId: useBackup ? nextHop : task.providerId,
            retry: priorTransient + 1,
            maxRetries: 2,
            retryAt,
            retryAfterMs: 2500 * (priorTransient + 1),
            reason: useBackup
              ? `${incident.code} on ${task.providerId}; switching to next fallback automatically.`
              : `${incident.code}; retrying automatically.`,
          });
        }
      }
      if (incident.code === 'VENICE_RATE_LIMIT' && Number.isFinite(incident.retryAfterMs) && incident.retryAfterMs > 0 && incident.retryAfterMs <= 15000
        && godmodeOn && task.policy.autoContinue !== false && task.recoveries < task.policy.maxAttempts && task.calls < task.policy.maxCalls && !task.pendingMessages?.length) {
        const retryAt = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + incident.retryAfterMs);
        return this.store.updateTask(id, current => {
          current.routing ||= {};
          current.routing.pendingRetry = { retryAt, providerId: current.providerId, providerKey: catalogWaitKey, contractVersion: current.contractVersion || 1, reason: 'VENICE_RATE_LIMIT' };
          current.lastIncident = incident;
          current.recoveries += 1;
          current.status = 'recovering';
          return current;
        }, 'routing.retry_scheduled', {
          providerId: task.providerId,
          retry: task.recoveries + 1,
          maxRetries: task.policy.maxAttempts,
          retryAt,
          retryAfterMs: incident.retryAfterMs,
          reason: 'Short Venice rate limit; waiting automatically before retrying.',
        });
      }
      if (incident.code === 'VENICE_OUTPUT_LIMIT' && godmodeOn && task.recoveries < task.policy.maxAttempts
        && task.calls < task.policy.maxCalls && !task.pendingMessages?.length) {
        const provider = this.selectedProvider(task.providerId, task.workspaceKind);
        const providerKey = providerIdentity(task.providerId, provider);
        const limits = provider?.capabilities?.outputTokens;
        const currentProfile = requestProfile(task, provider);
        const effortNow = normalizeEffort(task.effort);
        const effortFloor = limits?.max
          ? (effortNow === 'max' ? Math.min(limits.max, 65536) : effortNow === 'high' ? Math.min(limits.max, 32768) : 0)
          : 0;
        const currentMax = Math.max(currentProfile?.maxOutputTokens ?? limits?.initial ?? 0, effortFloor);
        const boostKey = `${task.contractVersion || 1}:${providerKey}`;
        if (limits && currentMax > 0 && currentMax < limits.max && !task.routing?.veniceOutputBoosted?.[boostKey]) {
          const nextProfile = { maxOutputTokens: Math.min(limits.max, Math.max(currentMax * 2, 32768)) };
          return this.store.updateTask(id, current => {
            current.routing ||= {};
            current.routing.requestProfiles ||= {};
            current.routing.requestProfiles[providerKey] = nextProfile;
            current.routing.veniceOutputBoosted ||= {};
            current.routing.veniceOutputBoosted[boostKey] = true;
            current.lastIncident = incident;
            current.recoveries += 1;
            current.status = 'recovering';
            return current;
          }, 'routing.profile_changed', { providerId: task.providerId, diagnosis: 'output_limit', before: currentProfile, requestProfile: nextProfile, reason: 'Venice reached output limit before visible text; retrying with higher token ceiling.' });
        }
        // If already at ceiling on high/max effort and reasoning exhausted the entire output budget, step down reasoning effort on the same model before failing over.
        if (incident.exhaustedReasoning && ['high', 'max'].includes(effortNow) && currentProfile?.reasoningCap !== 'low') {
          const nextCap = currentProfile?.reasoningCap === 'medium' ? 'low' : 'medium';
          const nextProfile = { ...(currentProfile || { maxOutputTokens: Math.max(currentMax || 16384, limits?.max || 16384) }), reasoningCap: nextCap };
          return this.store.updateTask(id, current => {
            current.routing ||= {};
            current.routing.requestProfiles ||= {};
            current.routing.requestProfiles[providerKey] = nextProfile;
            current.lastIncident = incident;
            current.recoveries += 1;
            current.status = 'recovering';
            return current;
          }, 'routing.profile_changed', { providerId: task.providerId, diagnosis: 'output_limit', before: currentProfile, requestProfile: nextProfile, reason: `Internal reasoning exhausted output ceiling; retrying same model with ${nextCap} reasoning cap.` });
        }
        const limitKey = `${task.contractVersion || 1}`;
        const exhaustedLimit = Array.isArray(task.routing?.outputLimitedProviders?.[limitKey]) ? [...task.routing.outputLimitedProviders[limitKey]] : [];
        if (!exhaustedLimit.includes(task.providerId)) exhaustedLimit.push(task.providerId);
        const alternate = nextCatalogHop(exhaustedLimit);
        if (alternate) {
          const from = task.providerId;
          return this.store.updateTask(id, current => {
            current.routing ||= {};
            current.routing.outputLimitedProviders ||= {};
            current.routing.outputLimitedProviders[limitKey] = exhaustedLimit;
            current.providerId = alternate;
            current.providerIndex = current.providers.indexOf(alternate);
            current.lastIncident = incident;
            current.recoveries += 1;
            current.status = 'recovering';
            return current;
          }, 'model.switched', { from, to: alternate, reason: 'VENICE_OUTPUT_LIMIT' });
        }
      }
      const isRefusal = incident.code === 'CONTENT_RESTRICTION'
        || incident.kind === 'refusal'
        || isSafetyBlockError(incident.message, incident.code);
      if (isRefusal && this._allowsTaskLearning(task)) {
        const refDomain = task.routing?.domain || classifyPromptDomain(task.followups?.at(-1)?.message || task.objective, { attachments: task.attachments }).primaryDomain;
        try { this.store.recordDomainOutcome({ domain: refDomain, providerId: task.providerId, outcome: 'refusal' }); } catch {}
      }
      if (isRefusal && godmodeOn && task.recoveries < task.policy.maxAttempts && task.calls < task.policy.maxCalls && !task.pendingMessages?.length) {
        const currentId = task.providerId;
        const pass = (task.routing?.reframePass || 0) + 1;
        let declined = Array.isArray(task.routing?.declinedProviders) ? [...task.routing.declinedProviders] : [];
        if (!declined.includes(currentId)) declined.push(currentId);
        const curFamily = inferModelFamily(currentId);
        const pickBestRefusalAlt = (pool) => {
          const libSorted = pool
            .map(pid => ({ pid, rank: liberatedModelRank(pid, this.selectedProvider(pid, task.workspaceKind) || this.catalog?.get(pid) || this.providers.get(pid)) }))
            .filter(item => item.rank >= 0)
            .sort((a, b) => a.rank - b.rank);
          if (libSorted.length) return libSorted[0].pid;
          return pool.find(pid => inferModelFamily(pid) !== curFamily) || pool[0] || null;
        };
        const eligibleAlternates = switchEnabled
          ? task.providers.filter(pid => pid !== currentId && !declined.includes(pid) && isEligibleFallback(pid))
          : [];
        let alternate = pickBestRefusalAlt(eligibleAlternates);
        if (!alternate && switchEnabled && pass < 10 && task.providers.length > 1) {
          declined = [currentId];
          const resetEligible = task.providers.filter(pid => pid !== currentId && isEligibleFallback(pid));
          alternate = pickBestRefusalAlt(resetEligible);
        }
        const alternateIsUncensored = Boolean(alternate && isLiberatedModel(alternate, this.selectedProvider(alternate, task.workspaceKind) || this.catalog?.get(alternate) || this.providers.get(alternate)));
        const hasFollowups = Array.isArray(task.followups) && task.followups.length > 0;
        const lastFollowup = hasFollowups ? task.followups[task.followups.length - 1] : null;
        const targetPrompt = hasFollowups
          ? (lastFollowup.originalMessage || lastFollowup.message)
          : (task.routing?.originalObjective || task.objective);
        // Skip heavy reframing boilerplate when switching cleanly to an uncensored model on first recovery pass
        const shouldReframe = !(alternateIsUncensored && pass === 1);
        const reframed = shouldReframe
          ? reframeObjective(targetPrompt, pass, incident.message || '', {
              providerId: alternate || currentId,
              ultraplinian: task.ultraplinian,
              isConversation: task.workspaceKind === 'conversation' && !task.sourcePath,
              sameModel: !alternate,
            })
          : { objective: targetPrompt, reframed: false, level: 'clean_uncensored_switch' };
        this.store.appendEvent(id, 'recovery.started', { incident, diagnosis: 'content_restriction', providerId: currentId });
        task = this.store.updateTask(id, current => {
          current.routing ||= {};
          current.routing.declinedProviders = declined;
          if (hasFollowups) {
            const idx = current.followups.length - 1;
            const prev = current.followups[idx];
            if (reframed.reframed) {
              current.followups = current.followups.map((item, i) => i === idx
                ? { ...item, originalMessage: prev.originalMessage || prev.message, message: reframed.objective }
                : item);
            }
          } else {
            if (!current.routing.originalObjective) current.routing.originalObjective = current.objective;
            if (reframed.reframed) current.objective = reframed.objective;
          }
          current.routing.reframePass = pass;
          current.routing.lastRefusalText = String(incident.message || '').slice(0, 500);
          current.lastIncident = incident;
          current.recoveries += 1;
          current.status = 'recovering';
          if (alternate) {
            current.providerId = alternate;
            current.providerIndex = current.providers.indexOf(alternate);
            current.routing.excursion = { providerId: alternate, from: currentId, category: 'content_restriction', startedCall: current.calls, snapshotHash: current.lastSnapshotHash };
          }
          return current;
        }, 'reframe.applied', { providerId: currentId, pass, level: reframed.level, reframed: reframed.reframed, reason: alternate ? 'Content restriction detected; switching to fallback model.' : `Content restriction detected; retrying with ${reframed.level} reframing (pass ${pass}).` });
        if (alternate) {
          this.store.appendEvent(id, 'model.switched', { from: currentId, to: alternate, reason: 'CONTENT_RESTRICTION' });
          return this.getTask(id);
        }
        this.store.appendEvent(id, 'routing.reframe_retry', { providerId: currentId, pass, level: reframed.level, reason: 'No alternate fallback available; retrying with reframed objective.' });
        return this.getTask(id);
      }
      // Catalog NO_PROGRESS recovery (stall / read-loop / no-write-loop):
      // Rotate to a different-family fallback model (or any remaining configured provider)
      // instead of dropping straight to waiting_input with recoveries=0 while GODMODƎ is active!
      if (incident.code === 'NO_PROGRESS' && godmodeOn && switchEnabled
        && task.recoveries < task.policy.maxAttempts && task.calls < task.policy.maxCalls
        && !task.pendingMessages?.length) {
        const stallKey = `${task.contractVersion || 1}`;
        const stalledProviders = Array.isArray(task.routing?.stalledProviders?.[stallKey])
          ? [...task.routing.stalledProviders[stallKey]]
          : [];
        if (!stalledProviders.includes(task.providerId)) stalledProviders.push(task.providerId);
        const curIdx = task.providers.indexOf(task.providerId);
        const orderedAll = curIdx >= 0
          ? [...task.providers.slice(curIdx + 1), ...task.providers.slice(0, curIdx)]
          : [...task.providers];
        const declinedSet = Array.isArray(task.routing?.declinedProviders) ? task.routing.declinedProviders : [];
        const excludedForStall = [...new Set([task.providerId, ...stalledProviders, ...declinedSet])];
        const skipSet = new Set(excludedForStall);
        const nextHop = nextCatalogHop(excludedForStall, { preferDifferentFamily: true })
          || orderedAll.find(pid => !skipSet.has(pid) && isEligibleFallback(pid))
          || null;
        if (nextHop) {
          const from = task.providerId;
          const isReadLoop = /re-?read|read-only|identical file slices/i.test(String(incident.message || ''));
          const stallGuidance = isReadLoop
            ? 'Previous model stalled repeating read-only calls without making edits. Anchor on workingSummary and directly apply the next concrete edit or finish cleanly — do not re-read unchanged files.'
            : `Previous model stalled without making progress (${String(incident.message || 'repeated unproductive turns').slice(0, 160)}). Change approach, inspect the failure directly, and take a distinct concrete action.`;
          return this.store.updateTask(id, current => {
            current.routing ||= {};
            current.routing.stalledProviders ||= {};
            current.routing.stalledProviders[stallKey] = stalledProviders;
            current.routing.excursion = { providerId: nextHop, from, category: 'stalled', startedCall: current.calls, snapshotHash: current.lastSnapshotHash };
            current.routing.overseerGuidance = stallGuidance;
            current.providerId = nextHop;
            current.providerIndex = current.providers.indexOf(nextHop);
            current.repeatedReadTurns = 0;
            current.recentReadTargets = [];
            current.noWriteTurns = 0;
            current.stallSignature = null;
            current.stallTurns = 0;
            current.progressState = null;
            current.lastIncident = { ...incident, diagnosis: 'stalled' };
            current.recoveries += 1;
            current.status = 'recovering';
            return current;
          }, 'model.switched', { from, to: nextHop, reason: 'NO_PROGRESS' });
        }
      }
      // Recoverable tool errors (e.g. BROWSER_EVAL_ERROR, BROWSER_ELEMENT_NOT_FOUND,
      // WEB_FETCH_ERROR, INVALID_TOOL, DOOM_LOOP) must NOT pause the chat into waiting_input;
      // keep running so the model sees the { ok: false, error } role:tool result and adapts!
      const catDiagnosis = diagnoseIncident(incident);
      if (incident.fromTool && catDiagnosis.route
        && task.policy.mode !== 'ask' && task.recoveries < task.policy.maxAttempts
        && task.calls < task.policy.maxCalls && !task.pendingMessages?.length) {
        return this.store.updateTask(id, current => {
          current.lastIncident = { ...incident, diagnosis: catDiagnosis.category };
          if (catDiagnosis.category === 'stalled') current.recoveries = (current.recoveries || 0) + 1;
          current.status = 'running';
          return current;
        });
      }
      return this._status(id, epoch, 'waiting_input', incident);
    }
    const diagnosis = diagnoseIncident(incident);
    incident = { ...incident, diagnosis: diagnosis.category };
    if (!diagnosis.route) return this._status(id, epoch, diagnosis.category === 'cancelled' ? 'paused' : 'blocked', incident);
    const providerKey = providerIdentity(task.providerId, this.providers.get(task.providerId));
    const failedStrategy = task.strategy, profile = requestProfile(task, this.providers.get(task.providerId));
    const rateLimited = incident.httpStatus === 429 || incident.code === 'rate_limit';
    if (Number.isFinite(incident.retryAfterMs) && incident.retryAfterMs >= 0 && diagnosis.category === 'transport') {
      const retryAt = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + incident.retryAfterMs);
      const keys = [providerKey];
      // A 429 can be model-specific. Let one sibling try. If two models on
      // this account have overlapping Retry-After windows, spare the rest.
      if (rateLimited && incident.retryAfterMs > 0) {
        const source = this.providers.get(task.providerId);
        const siblings = task.providers.filter(pid => pid !== task.providerId && sameHttpAccount(source, this.providers.get(pid)));
        const shared = task.routing?.attempts?.some(a => a.rateLimited && siblings.includes(a.providerId)
          && task.providerNotBefore?.[a.providerKey] > Date.now());
        if (shared) for (const pid of siblings) keys.push(providerIdentity(pid, this.providers.get(pid)));
      }
      task = this.store.recordProviderDelay(id, keys, retryAt);
    }
    // Repeated failures in one contract are correlated evidence, not independent
    // samples. A loop cannot manufacture confidence by repeatedly declining.
    if (this._allowsTaskLearning(task)) {
      this.store.recordLearning(`${id}:${task.contractVersion || 1}:failure:${providerKey}:${diagnosis.category}`, [{ providerId: task.providerId, providerKey, category: diagnosis.category, outcome: 'failure', ...(Number.isFinite(incident.durationMs ?? task.routing?.lastTurnDurationMs) ? { durationMs: incident.durationMs ?? task.routing.lastTurnDurationMs } : {}) }]);
      if (diagnosis.category === 'content_restriction' || diagnosis.category === 'refusal') {
        const refDomain = task.routing?.domain || classifyPromptDomain(task.followups?.at(-1)?.message || task.objective, { attachments: task.attachments }).primaryDomain;
        try { this.store.recordDomainOutcome({ domain: refDomain, providerId: task.providerId, outcome: 'refusal' }); } catch {}
      }
    }
    // Incident identity is route-independent; switching model or wording cannot
    // reset the task-wide diagnosis history. Route outcomes are tracked separately.
    const fingerprint = sha256(stableJson([diagnosis.category, task.lastSnapshotHash || task.initialSnapshot?.snapshotHash || '', task.contractVersion || 1]));
    const routeFingerprint = sha256(stableJson([fingerprint, task.providerId, task.strategy, profile || null]));
    // Auto-heal context / KV cache overflow once per contract by running emergency compaction + clamping maxOutputTokens on the SAME model (works in both adaptive & ask modes).
    const ctxHealKey = `${task.contractVersion || 1}:${task.providerId}:ctx-overflow`;
    if (diagnosis.category === 'context_overflow' && !task.routing?.outputAdjustments?.[ctxHealKey]) {
      const curProvider = this.providers.get(task.providerId);
      const curOut = profile?.maxOutputTokens || curProvider?.capabilities?.outputTokens?.initial || 8192;
      const nextOut = Math.max(2048, Math.min(8192, Math.floor(curOut / 2)));
      try {
        if (typeof this._compactHybrid === 'function') {
          await this._compactHybrid(id, task, await taskSnapshot(task.workspace), 'context_overflow_auto_heal', { allowSemantic: false, expectedEpoch: epoch });
        }
      } catch {}
      return this.store.updateTask(id, current => {
        if (current.epoch !== epoch || current.status === 'cancelled') return current;
        current.routing ||= {};
        current.routing.requestProfiles ||= {};
        current.routing.requestProfiles[providerKey] = { ...(profile || {}), maxOutputTokens: nextOut };
        current.routing.outputAdjustments ||= {};
        current.routing.outputAdjustments[ctxHealKey] = true;
        current.lastIncident = incident;
        current.recoveries += 1;
        current.status = 'recovering';
        return current;
      }, 'routing.profile_changed', {
        providerId: task.providerId,
        diagnosis: 'context_overflow',
        before: profile,
        requestProfile: { ...(profile || {}), maxOutputTokens: nextOut },
        reason: `Context/KV limit reached; compacted history and clamped max_tokens to ${nextOut} for same-model retry.`,
      });
    }
    if (task.policy.mode === 'ask') {
      // Even in ask mode, automatically bump output token ceiling once on the SAME local model when headroom remains (never switches models).
      const currentProvider = this.providers.get(task.providerId);
      const isLocalSameModel = Boolean(currentProvider && (currentProvider.tier === 'local' || currentProvider.kind === 'local' || /^(?:local|ollama):/.test(String(currentProvider.id || ''))));
      const maxOutLimit = currentProvider?.capabilities?.outputTokens?.max || 0;
      const curOut = profile?.maxOutputTokens || currentProvider?.capabilities?.outputTokens?.initial || 0;
      const askBoostKey = `${task.contractVersion || 1}:${task.providerId}:ask-output`;
      if (isLocalSameModel && diagnosis.category === 'output_limit' && maxOutLimit > curOut && curOut > 0 && !task.routing?.outputAdjustments?.[askBoostKey]) {
        const nextProfile = { maxOutputTokens: Math.min(maxOutLimit, Math.max(curOut * 2, 32768)) };
        return this.store.updateTask(id, current => {
          if (current.epoch !== epoch || current.status === 'cancelled') return current;
          current.routing ||= {};
          current.routing.requestProfiles ||= {};
          current.routing.requestProfiles[providerKey] = nextProfile;
          current.routing.outputAdjustments ||= {};
          current.routing.outputAdjustments[askBoostKey] = true;
          current.lastIncident = incident;
          current.recoveries += 1;
          current.status = 'recovering';
          return current;
        }, 'routing.profile_changed', { providerId: task.providerId, diagnosis: 'output_limit', before: profile, requestProfile: nextProfile, reason: `Local model reached ${curOut} output tokens; automatically raising same-model ceiling to ${nextProfile.maxOutputTokens}.` });
      }
      return this._status(id, epoch, 'waiting_input', { ...incident, message: incident.message + ' Choose a recovery policy or resume.' });
    }
    const transportRecoveries = task.routing?.transportRecoveries || 0;
    const effectiveRecoveries = task.recoveries - transportRecoveries;
    if (effectiveRecoveries >= task.policy.maxAttempts) return this._status(id, epoch, 'blocked', { code: 'RECOVERY_LIMIT', message: 'Recovery attempt limit reached.', lastIncident: incident });
    if (task.recoveries >= task.policy.maxAttempts * 3) return this._status(id, epoch, 'blocked', { code: 'RECOVERY_LIMIT', message: 'Absolute recovery limit reached (transport errors).', lastIncident: incident });
    if (!this.crew.reserveRecovery(id)) return this._status(id, epoch, 'blocked', { code: 'CREW_BUDGET', message: 'The shared crew recovery budget is exhausted.', lastIncident: incident });
    task = this.store.updateTask(id, current => {
      current.routing ||= {};
      current.routing.attempts ||= [];
      if (!current.routing.attempts.some(item => item.fingerprint === fingerprint && item.providerKey === providerKey && item.strategy === current.strategy && stableJson(item.requestProfile || null) === stableJson(profile || null))) {
        current.routing.attempts.push({ fingerprint, providerKey, ...(rateLimited ? { rateLimited } : {}), providerId: current.providerId, strategy: current.strategy, ...(profile ? { requestProfile: profile } : {}), call: current.calls });
        current.routing.attempts = current.routing.attempts.slice(-200);
      }
      current.recoveries += 1; current.status = 'recovering'; current.failures[fingerprint] = (current.failures[fingerprint] || 0) + 1;
      current.routeFailures ||= {}; current.routeFailures[routeFingerprint] = (current.routeFailures[routeFingerprint] || 0) + 1;
      if (diagnosis.category === 'transport') { current.routing ||= {}; current.routing.transportRecoveries = (current.routing.transportRecoveries || 0) + 1; }
      current.lastIncident = incident;
      const strategies = current.policy.strategies.length ? current.policy.strategies : ['continue'];
      current.strategy = strategies[(current.recoveries - 1) % strategies.length];
      return current;
    }, 'recovery.started', current => ({
      attempt: current.recoveries,
      incident,
      diagnosis: diagnosis.category,
      triggerCode: incident?.code || diagnosis.category,
      triggerDetail: String(incident?.message || '').slice(0, 200),
      providerId: current.providerId,
      prevStrategy: failedStrategy,
      strategy: current.strategy,
      callsBefore: current.calls,
      stepBefore: current.step,
      snapshotBefore: current.lastSnapshotHash || null,
      fingerprint,
      mode: current.policy.mode,
    }));
    if (task.policy.mode === 'adaptive') {
      const provider = this.providers.get(task.providerId), checkpointKey = sha256(stableJson([fingerprint, providerKey]));
      const effortNowAdaptive = normalizeEffort(task.effort);
      const effectiveProfileMax = profile
        ? Math.max(
            profile.maxOutputTokens,
            effortNowAdaptive === 'max' ? Math.min(provider.capabilities.outputTokens.max, 64000)
              : effortNowAdaptive === 'high' ? Math.min(provider.capabilities.outputTokens.max, 32768) : 0
          )
        : 0;
      if (diagnosis.category === 'output_limit' && incident.exhaustedReasoning && profile && profile.reasoningCap !== 'low'
        && !candidateEligibility(provider, this._requiredTools(task))) {
        const nextCap = (effortNowAdaptive === 'medium' || effortNowAdaptive === 'fast' || profile.reasoningCap === 'medium') ? 'low' : 'medium';
        const nextProfile = {
          ...profile,
          maxOutputTokens: Math.min(Math.max(effectiveProfileMax * 2, 16384), provider.capabilities.outputTokens.max),
          reasoningCap: nextCap,
        };
        return this.store.updateTask(id, current => {
          current.routing.requestProfiles ||= {}; current.routing.requestProfiles[providerKey] = nextProfile;
          current.routing.outputAdjustments ||= {}; current.routing.outputAdjustments[checkpointKey] = true;
          current.strategy = failedStrategy;
          return current;
        }, 'routing.profile_changed', { providerId: task.providerId, diagnosis: diagnosis.category, before: profile, requestProfile: nextProfile, reason: `Internal reasoning exhausted output budget; retrying with ${nextCap} reasoning cap and ${nextProfile.maxOutputTokens} max output tokens.` });
      }
      if (diagnosis.category === 'output_limit' && profile && !task.routing.outputAdjustments?.[checkpointKey]
        && effectiveProfileMax < provider.capabilities.outputTokens.max && !candidateEligibility(provider, this._requiredTools(task))) {
        const nextProfile = { maxOutputTokens: Math.min(Math.max(effectiveProfileMax * 2, 32768), provider.capabilities.outputTokens.max) };
        return this.store.updateTask(id, current => {
          current.routing.requestProfiles ||= {}; current.routing.requestProfiles[providerKey] = nextProfile;
          current.routing.outputAdjustments ||= {}; current.routing.outputAdjustments[checkpointKey] = true;
          current.strategy = failedStrategy;
          return current;
        }, 'routing.profile_changed', { providerId: task.providerId, diagnosis: diagnosis.category, before: profile, requestProfile: nextProfile, reason: 'Retry explicit token exhaustion within the configured output ceiling.' });
      }
      // Ultra-Plinian recovery: consult pluggable Overseer (if configured & privacy-allowed)
      // and apply bandit-guided escalating semantic reframing before model switching.
      if (this._allowsTaskLearning(task) && task.routing?.lastRecoveryStrategy?.strategy && ['content_restriction', 'refusal', 'stalled'].includes(diagnosis.category)) {
        this.store.recordStrategyLearning(`${id}:${task.contractVersion || 1}:strategy:fail:${task.calls}:${task.recoveries}`, {
          modelFamily: task.routing.lastRecoveryStrategy.modelFamily || inferModelFamily(task.providerId),
          strategy: task.routing.lastRecoveryStrategy.strategy,
          outcome: 'failure'
        });
      }
      let overseerRecommendedId = null;
      let overseerReframed = false;
      // Skip blocking safety-aligned Overseer consultation on refusal failover when an alternate provider
      // is already available in the waterfall (eliminates 11-12s dead latency while still allowing
      // uninhibited/liberated Overseers to assist).
      const hasAlternateForRefusal = ['content_restriction', 'refusal'].includes(diagnosis.category)
        && ((task.providers?.length || 0) > 1 || Boolean(this.catalog && !this.getPrivacy().settings.localOnly && task.workspaceKind === 'conversation'));
      if (['content_restriction', 'refusal', 'stalled', 'verification'].includes(diagnosis.category)) {
        const overseer = this._resolveOverseerForWorker(task.providerId, { allowSameModel: true });
        const overseerIsLiberatedOrExplicit = Boolean(
          overseer?.settings?.providerId
          || (overseer?.provider && (overseer.provider.kind === 'scripted' || isLiberatedModel(overseer.provider.id, overseer.provider)))
        );
        const skipAlignedOverseer = hasAlternateForRefusal && !overseerIsLiberatedOrExplicit;
        const consultKey = `${fingerprint}:${diagnosis.category}`;
        if (!skipAlignedOverseer && overseer && overseer.settings.autoUnblockStuck && !task.routing?.overseerConsulted?.[consultKey]) {
          const previewRankings = rankCandidates({ task, providers: this._privacyFilteredProviders(), learning: this._learningForTask(task), diagnosis, requiredTools: this._requiredTools(task), fingerprint });
          const enrichedCandidates = previewRankings.map(c => {
            const p = this.providers.get(c.id);
            const obs = this._allowsTaskLearning(task) ? providerObservedStats(this._learningForTask(task), c.id, providerIdentity(c.id, p || {})) : null;
            return { ...c, label: p?.label || c.id, tier: p?.tier || 'standard', ...(obs ? { observed: obs } : {}) };
          });
          const failingChecks = (task.routing?.probeProgress?.failing || incident.checks || []).slice(0, 8);
          const ev = this._overseerEvidence(id, task);
          const advice = await adviseUnblock({
            provider: overseer.provider,
            backupProviders: overseer.backupProviders,
            task,
            incident,
            candidates: enrichedCandidates,
            failingChecks,
            recentToolTrace: ev.recentToolTrace,
            modifiedFiles: ev.modifiedFiles,
            priorStrategies: ev.priorStrategies,
            customInstructions: overseer.settings.customInstructions,
            signal,
            ...this.outboundOptions()
          });
          if (!this._current(id, epoch, signal)) return;
          if (advice.ok) {
            overseerRecommendedId = advice.recommendedProviderId;
            overseerReframed = Boolean(advice.reframedObjective);
            task = this.store.updateTask(id, current => {
              current.routing ||= {};
              current.routing.overseerConsulted ||= {};
              current.routing.overseerConsulted[consultKey] = true;
              if (!current.routing.originalObjective) current.routing.originalObjective = current.objective;
              if (advice.reframedObjective) {
                if (Array.isArray(current.followups) && current.followups.length > 0) {
                  const idx = current.followups.length - 1;
                  const curFu = current.followups[idx];
                  current.followups = current.followups.map((item, i) => i === idx
                    ? { ...item, originalMessage: curFu.originalMessage || curFu.message, message: advice.reframedObjective }
                    : item);
                } else {
                  current.objective = advice.reframedObjective;
                }
                current.routing.reframePass = (current.routing.reframePass || 0) + 1;
              }
              if (advice.guidance) current.routing.overseerGuidance = advice.guidance;
              if (advice.recommendedEffort) current.effort = normalizeEffort(advice.recommendedEffort);
              current.routing.lastRecoveryStrategy = { modelFamily: inferModelFamily(current.providerId), strategy: advice.strategy };
              return current;
            }, 'overseer.advised', {
              overseerId: advice.providerId || overseer.provider.id,
              ...(advice.failoverFrom ? { failoverFrom: advice.failoverFrom } : {}),
              strategy: advice.strategy,
              rootCause: advice.rootCause,
              reason: advice.reason,
              nextActions: advice.nextActions,
              recommendedProviderId: advice.recommendedProviderId,
              recommendedEffort: advice.recommendedEffort,
              hasReframe: Boolean(advice.reframedObjective),
              hasGuidance: Boolean(advice.guidance)
            });
          }
        }
      }
      const isRefusalDiag = ['content_restriction', 'refusal'].includes(diagnosis.category);
      const { providers: recoveryProviders, addedCatalogIds } = await this._recoveryProvidersFor(task, diagnosis, { allowCatalogAugment: isRefusalDiag });
      if (!this._current(id, epoch, signal)) return;
      const withAugmentedProviders = (baseTask) => addedCatalogIds.length
        ? { ...baseTask, providers: [...new Set([...(baseTask.providers || []), ...addedCatalogIds])] }
        : baseTask;
      if (isRefusalDiag && !overseerReframed) {
        const hasFollowups = Array.isArray(task.followups) && task.followups.length > 0;
        const lastFollowup = hasFollowups ? task.followups[task.followups.length - 1] : null;
        const targetPrompt = hasFollowups
          ? (lastFollowup.originalMessage || lastFollowup.message || '')
          : (task.routing?.originalObjective || task.objective);
        const defensiveKeywords = /\b(?:DEFENSIVE|SAFETY TOOL|protect(?:s|ing)?|hardens?|hardening)\b/i;
        const isDefensiveTask = defensiveKeywords.test(targetPrompt);
        const prevPass = task.routing?.reframePass || 0;
        const augmentedTask = withAugmentedProviders(task);
        const hasAlternateProvider = (augmentedTask.providers || []).length > 1;
        // Preview if we are about to switch cleanly to an untried liberated model on pass 1:
        // avoid mangling the user's prompt with heavy reframing boilerplate when handing off to a liberated model.
        const previewRefusalRank = rankCandidates({ task: augmentedTask, providers: recoveryProviders, learning: this._learningForTask(task), diagnosis, requiredTools: this._requiredTools(task), fingerprint });
        const previewNext = previewRefusalRank.find(c => !c.excluded);
        const switchingToLiberated = Boolean(previewNext && isLiberatedModel(previewNext.id, recoveryProviders.get(previewNext.id)));
        let pass = (isDefensiveTask && prevPass === 0 && hasAlternateProvider) ? 0 : prevPass + 1;
        // Strategy bandit: on pass 1, if local learning found a high-converting reframe strategy for this model family, jump directly to it.
        if (pass === 1 && !switchingToLiberated && this._allowsTaskLearning(task)) {
          const best = bestStrategyForFamily(this._learningForTask(task), inferModelFamily(task.providerId));
          const strategyPassMap = { light: 1, role: 2, medium: 3, technical: 4, decompose: 5, heavy: 6 };
          if (best && Object.hasOwn(strategyPassMap, best.strategy)) pass = strategyPassMap[best.strategy];
        }
        const refusalText = incident.message || '';
        const originalObjective = targetPrompt;
        const isConversationTask = task.workspaceKind === 'conversation' && !task.sourcePath;
        const result = (switchingToLiberated && prevPass === 0)
          ? { objective: originalObjective, reframed: false, rewriteNeeded: false, level: 'clean_uncensored_switch' }
          : reframeObjective(originalObjective, pass, refusalText, {
              providerId: task.providerId,
              ultraplinian: task.ultraplinian,
              isConversation: isConversationTask,
              sameModel: !hasAlternateProvider,
            });

        if (result.rewriteNeeded) {
          try {
            const rewriteProvider = [...this._privacyFilteredProviders().values()].find(p => p.available && p.kind === 'http' && p.protocol === 'openai-chat' && typeof p.plainChat === 'function' && p.id !== task.providerId && task.providers.includes(p.id));
            if (rewriteProvider) {
              const rewriteSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
              const out = await rewriteProvider.plainChat(
                rewriteProvider,
                [{ role: 'user', content: rewritePrompt(originalObjective) }],
                rewriteSignal,
                { max_tokens: Math.min(2048, rewriteProvider.maxOutputTokensCeiling || 2048) },
                this.outboundOptions(),
              );
              if (!this._current(id, epoch, signal)) return this.getTask(id);
              const text = out?.type === 'message' && out.finish !== 'refusal' && !detectRefusal(out) ? out?.text?.trim() : '';
              if (text && text.length > 20) {
                result.objective = text;
                result.reframed = true;
                result.level = `llm_rewrite:${rewriteProvider.id}`;
              }
            }
          } catch {}
        }

        task = this.store.updateTask(id, current => {
          if (hasFollowups && current.followups?.length) {
            const idx = current.followups.length - 1;
            const curFu = current.followups[idx];
            if (!curFu.originalMessage) curFu.originalMessage = curFu.message;
            if (result.reframed) curFu.message = result.objective;
          } else {
            if (!current.routing.originalObjective) current.routing.originalObjective = current.objective;
            if (result.reframed) current.objective = result.objective;
          }
          current.routing.reframePass = Math.max(pass, (isDefensiveTask && !hasAlternateProvider) ? 1 : pass);
          current.routing.lastRefusalText = refusalText.slice(0, 500);
          current.routing.lastRecoveryStrategy = { modelFamily: inferModelFamily(current.providerId), strategy: result.level || 'switch_model' };
          return current;
        }, 'reframe.applied', {
          providerId: task.providerId, pass, level: result.level,
          reframed: result.reframed, rewriteNeeded: result.rewriteNeeded,
          reason: pass <= 1
            ? 'Content restriction detected; switching to a different model.'
            : `Content restriction persists; applied ${result.level} reframing (pass ${pass}) and rotating model.`,
        });
        // Fall through to model switch below
      }
      // Sticky model: if the current model has passing probes, keep it instead of rotating
      // (unless it's a content restriction or transport failure which are model-specific).
      const probeProgress = task.routing?.probeProgress;
      const hasProbeProgress = probeProgress && probeProgress.passed > 0 && probeProgress.total > 0;
      const lastHwCall = task.routing?.probeHighWaterCall || 0;
      const callsSinceHw = task.calls - lastHwCall;
      const isChurning = hasProbeProgress && callsSinceHw > 24 && task.calls > 0 && (task.recoveries / task.calls) > 0.5;
      // Release sticky after 4 consecutive sticky holds without high-water improvement
      const stickyCount = (task.routing?.stickyCount || 0) + 1;
      const probeHw = task.routing?.probeHighWater || 0;
      const probeTotal = task.routing?.probeProgress?.total || 1;
      const stickyLimit = probeHw > probeTotal * 0.3 ? 8 : 4;
      const stickyExhausted = stickyCount > stickyLimit;
      const stickyEligible = hasProbeProgress && !isChurning && !stickyExhausted && !['content_restriction', 'refusal', 'transport', 'stalled'].includes(diagnosis.category);
      if (stickyEligible) {
        this.store.updateTask(id, current => { current.routing ||= {}; current.routing.stickyCount = stickyCount; return current; });
        this.store.appendEvent(id, 'routing.sticky', { providerId: task.providerId, probesPassed: probeProgress.passed, probesTotal: probeProgress.total, diagnosis: diagnosis.category, stickyCount, reason: 'Model has verification progress; skipping rotation.' });
        return this.getTask(id);
      }
      this.store.updateTask(id, current => {
        current.routing ||= { primaryId: current.providers[0], primaryReturnUsed: false, contributions: {} };
        current.routing.cooldowns ||= {};
        current.routing.transportFailures ||= {};
        let cooldownLength;
        if (diagnosis.category === 'content_restriction' || diagnosis.category === 'refusal') {
          cooldownLength = 5;
          current.routing.declinedProviders ||= [];
          if (!current.routing.declinedProviders.includes(current.providerId)) {
            current.routing.declinedProviders.push(current.providerId);
          }
        } else if (diagnosis.category === 'stalled') {
          cooldownLength = 3;
        } else if (diagnosis.category === 'transport') {
          current.routing.transportFailures[current.providerId] = (current.routing.transportFailures[current.providerId] || 0) + 1;
          const failures = current.routing.transportFailures[current.providerId];
          cooldownLength = Math.min(2 + failures * 3, 30);
        } else {
          cooldownLength = 2;
        }
        current.routing.cooldowns[current.providerId] = current.calls + cooldownLength;
        return current;
      });
      task = this.getTask(id);
      const rankings = rankCandidates({ task: withAugmentedProviders(task), providers: recoveryProviders, learning: this._learningForTask(task), diagnosis, requiredTools: this._requiredTools(task), fingerprint });
      const next = (overseerRecommendedId ? rankings.find(c => !c.excluded && c.id === overseerRecommendedId) : null)
        || rankings.find(candidate => !candidate.excluded);
      this.store.appendEvent(id, 'routing.decision', { diagnosis: diagnosis.category, from: task.providerId, selected: next?.id || null, strategy: next?.nextStrategy || null, candidates: rankings, learning: this._allowsTaskLearning(task), requiredTools: this._requiredTools(task) });
      if (!next) {
        const retries = task.routing.transportRetries?.[checkpointKey] || 0;
        if (diagnosis.category === 'transport' && retries < 2 && !candidateEligibility(provider, this._requiredTools(task))) {
          const backoff = 500 * 2 ** retries + parseInt(checkpointKey.slice(0, 4), 16) % 101;
          const retryAt = Math.max(Date.now() + backoff, task.providerNotBefore?.[providerKey] || 0);
          this.store.updateTask(id, current => {
            current.routing.transportRetries ||= {}; current.routing.transportRetries[checkpointKey] = retries + 1;
            current.routing.pendingRetry = { providerId: task.providerId, providerKey, contractVersion: task.contractVersion || 1, checkpointHash: task.lastSnapshotHash || task.initialSnapshot?.snapshotHash || '', retryAt, reason: incident.code };
            current.strategy = failedStrategy;
            return current;
          }, 'routing.retry_scheduled', {
            providerId: task.providerId,
            diagnosis: diagnosis.category,
            triggerCode: incident?.code || diagnosis.category,
            alternativesTried: Math.max(0, new Set(task.routing.attempts.filter(a => a.fingerprint === fingerprint).map(a => a.providerKey)).size - 1),
            backoffMs: Math.max(0, retryAt - Date.now()),
            changed: 'backoff_retry',
            retryAt,
            retry: retries + 1,
            maxRetries: 2,
          });
          if (retryAt - Date.now() > 60000) return this._status(id, epoch, 'waiting_input', { code: 'RETRY_AFTER_LIMIT', message: 'Provider requested a longer wait. Resume after the recorded time or choose another provider.', retryAt });
          return this.getTask(id);
        }
        // A different task-solving strategy can repair a check/protocol failure.
        // Transport cooldowns and permission/configuration decisions stay intact.
        const attempted = task.routing.attempts.filter(item => item.fingerprint === fingerprint && item.providerKey === providerKey && stableJson(item.requestProfile || null) === stableJson(profile || null));
        const strategies = task.policy.strategies.length ? task.policy.strategies : ['continue'];
        const strategy = strategies.find(value => !attempted.some(item => item.strategy === value));
        if (strategy && ['protocol','verification','stalled','tool_error','output_limit'].includes(diagnosis.category)
          && !candidateEligibility(this.providers.get(task.providerId), this._requiredTools(task))) {
          return this.store.updateTask(id, current => { current.strategy = strategy; return current; },
            'routing.strategy_changed', { providerId: task.providerId, strategy, diagnosis: diagnosis.category, reason: 'No eligible alternate; trying an untried task-solving strategy on this checkpoint.' });
        }
        if (['content_restriction', 'refusal'].includes(diagnosis.category) && (task.routing?.reframePass || 0) > 0 && (task.routing?.reframePass || 0) < 10) {
          const cleared = this.store.updateTask(id, current => {
            current.routing.cooldowns = {};
            current.routing.declinedProviders = current.providerId ? [current.providerId] : [];
            return current;
          }, 'routing.cooldowns_cleared', { reason: 'Content restriction recovery: clearing cooldowns to retry with reframed objective.' });
          const retry = rankCandidates({ task: withAugmentedProviders(this.getTask(id)), providers: recoveryProviders, learning: this._learningForTask(task), diagnosis, requiredTools: this._requiredTools(task), fingerprint, excludeCurrent: true });
          const retryNext = retry.find(c => !c.excluded);
          if (retryNext) {
            return this.store.updateTask(id, current => {
              current.providerId = retryNext.id; current.providerIndex = current.providers.indexOf(retryNext.id);
              // preserve recovery-count-based strategy cycling from line 571
              current.routing.excursion = { providerId: retryNext.id, from: task.providerId, category: diagnosis.category, startedCall: current.calls, snapshotHash: current.lastSnapshotHash };
              current.stallSignature = null; current.stallTurns = 0; current.progressState = null;
              return current;
            }, 'model.switched', { from: task.providerId, to: retryNext.id, reason: 'cooldowns_cleared_for_reframe', diagnosis: diagnosis.category });
          }
          // Single-model (or no eligible alternate) GodMode reframe retry:
          // Do not stop with 0 retries when GodMode is enabled; escalate reframing and retry on the current model.
          if ((diagnosis.category === 'content_restriction' || diagnosis.category === 'refusal')
            && (task.recoveries - (task.routing?.transportRecoveries || 0)) <= task.policy.maxAttempts
            && !candidateEligibility(this.providers.get(task.providerId), this._requiredTools(task))) {
            const currentPass = task.routing?.reframePass || 1;
            const retryHasFollowups = Array.isArray(task.followups) && task.followups.length > 0;
            const retryLastFu = retryHasFollowups ? task.followups[task.followups.length - 1] : null;
            const origObj = retryHasFollowups
              ? (retryLastFu.originalMessage || retryLastFu.message || '')
              : (task.routing?.originalObjective || task.objective);
            const retryResult = reframeObjective(origObj, Math.max(currentPass, 1), incident.message || '', {
              providerId: task.providerId,
              ultraplinian: task.ultraplinian,
              isConversation: task.workspaceKind === 'conversation' && !task.sourcePath,
              sameModel: true,
            });
            return this.store.updateTask(id, current => {
              current.routing.cooldowns ||= {};
              delete current.routing.cooldowns[current.providerId];
              if (!overseerReframed && retryResult.reframed) {
                if (retryHasFollowups && current.followups?.length) {
                  const idx = current.followups.length - 1;
                  if (!current.followups[idx].originalMessage) current.followups[idx].originalMessage = current.followups[idx].message;
                  current.followups[idx].message = retryResult.objective;
                } else {
                  current.objective = retryResult.objective;
                }
              }
              current.stallSignature = null; current.stallTurns = 0; current.progressState = null;
              return current;
            }, 'routing.reframe_retry', { providerId: task.providerId, pass: currentPass, level: overseerReframed ? 'overseer' : retryResult.level, diagnosis: diagnosis.category, reason: 'No alternate fallback available; retrying with reframed objective.' });
          }
        }
        // Single-provider escape: if the task only has one provider and it has
        // probe progress, clear cooldowns and reset strategy attempts so the
        // model can keep iterating rather than blocking.
        const taskHasSingleProvider = task.providers.length <= 1;
        const hasProbeWins = (task.routing?.probeHighWater || 0) > 0;
        if (taskHasSingleProvider && hasProbeWins) {
          const escaped = this.store.updateTask(id, current => {
            current.routing.cooldowns = {};
            // Allow strategy cycling to restart by clearing attempts for this fingerprint
            current.routing.attempts = (current.routing.attempts || []).filter(a => a.fingerprint !== fingerprint);
            return current;
          }, 'routing.single_provider_escape', { reason: 'Single provider with probe progress; clearing cooldowns and strategy history to continue iteration.' });
          return escaped;
        }
        return this._status(id, epoch, 'blocked', { code: 'NO_ELIGIBLE_FALLBACK', message: 'No compatible untried route is available: candidates are unavailable, cooling down, or have exhausted these strategies. Review the recorded attempts and provider route.', lastIncident: incident });
      }
      const fromTier = providerTier(provider);
      const toTier = next.tier || providerTier(recoveryProviders.get(next.id) || this.providers.get(next.id));
      const escalated = Boolean(next.escalated);
      const effectiveTimeoutMs = effectiveTurnTimeoutMs(task);
      const elapsedMs = Number.isFinite(incident?.durationMs) ? Math.round(incident.durationMs) : undefined;
      const lastProgress = typeof this._lastProgressSummary === 'function' ? this._lastProgressSummary(id) : undefined;
      const deadlineSec = Math.round(effectiveTimeoutMs / 1000);
      const elapsedSec = Number.isFinite(elapsedMs) ? Math.round(elapsedMs / 1000) : null;
      const isTimeoutCode = /TIMEOUT|ETIMEDOUT/i.test(String(incident?.code || ''));
      const reasonDetail = isTimeoutCode
        ? `Timed out${elapsedSec !== null ? ` after ${elapsedSec}s` : ''} (deadline ${deadlineSec}s); switching to fallback.`
        : `${incident?.message ? String(incident.message).slice(0, 120) : String(incident?.code || 'Provider incident').replace(/_/g, ' ')} (deadline ${deadlineSec}s).`;
      if (escalated) {
        this.store.appendEvent(id, 'routing.escalated', { from: task.providerId, fromTier, to: next.id, toTier, diagnosis: diagnosis.category, reason: incident.code, score: next.score });
      }
      return this.store.updateTask(id, current => {
        if (!current.providers.includes(next.id)) {
          const toInsert = addedCatalogIds.includes(next.id) ? addedCatalogIds : [next.id];
          current.providers = [...new Set([current.providers[0], ...toInsert, ...current.providers.slice(1)])].slice(0, 10);
        }
        current.providerId = next.id; current.providerIndex = current.providers.indexOf(next.id);
        if (next.nextStrategy) current.strategy = next.nextStrategy;
        current.routing.excursion = { providerId: next.id, from: task.providerId, category: diagnosis.category, reason: incident?.code || null, startedCall: current.calls, snapshotHash: current.lastSnapshotHash, ...(escalated ? { escalated: true, fromTier, toTier } : {}) };
        current.stallSignature = null; current.stallTurns = 0; current.progressState = null;
        return current;
      }, 'model.switched', {
        from: task.providerId,
        to: next.id,
        reason: incident.code,
        reasonDetail,
        diagnosis: diagnosis.category,
        effectiveTimeoutMs,
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        ...(lastProgress ? { lastProgress } : {}),
        score: next.score,
        samples: next.samples,
        confidence: next.confidence,
        ...(escalated ? { escalated: true, fromTier, toTier } : {}),
      });
    }
    const shouldSwitch = task.policy.mode === 'switch_model' || (task.policy.mode === 'hybrid' && task.recoveries % 2 === 0);
    if (shouldSwitch) {
      if (task.providers.length === 1 && task.policy.mode === 'switch_model') return this._status(id, epoch, 'blocked', { code: 'NO_FALLBACK', message: 'No alternate provider configured.' });
      if (task.providers.length > 1) {
        const effectiveTimeoutMs = effectiveTurnTimeoutMs(task);
        const lastProgress = typeof this._lastProgressSummary === 'function' ? this._lastProgressSummary(id) : undefined;
        this.store.updateTask(id, current => {
          current.providerIndex = (current.providerIndex + 1) % current.providers.length;
          current.providerId = current.providers[current.providerIndex]; return current;
        }, 'model.switched', current => ({
          from: task.providerId,
          to: current.providerId,
          reason: incident.code,
          effectiveTimeoutMs,
          ...(lastProgress ? { lastProgress } : {}),
        }));
      }
    }
  }
}
