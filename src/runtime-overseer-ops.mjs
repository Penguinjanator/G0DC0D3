import { toolSucceeded } from './tool-outcome.mjs';
/* Extracted Runtime domain module: RuntimeOverseerOpsMixin */
import { isCatalogModel } from './venice-catalog.mjs';
import { clearWidgetDataCache } from './widget-engine.mjs';
import { join, resolve, sep } from 'node:path';
import { promises as fs } from 'node:fs';
import { sha256, taskTools, stableJson, clearSnapshotFileCache, MEMORY_MUTATIONS } from './broker.mjs';
import { DEFAULT_BROWSER_SETTINGS, normalizeBrowserSettings, findChromiumBinary } from './browser-env.mjs';
import { providerIdentity } from './routing.mjs';
import { extractDeclineSignature, buildConclaveLeaderboard, eloRankTier, providerDomainStats } from './learning.mjs';
import { deleteTaskVisualizer } from './visualizer.mjs';
import { DEFAULT_OVERSEER_SETTINGS, OVERSEER_POSTURES, normalizeOverseerSettings, scoreOverseerSuitability, coachTrajectory, judgeInterruptedOperation, explainPendingApproval, judgePermissionRisk, permissionSandboxContext, collectRecentOwnerApprovals } from './overseer.mjs';
import { DEFAULT_OVERWATCH_SETTINGS, OVERWATCH_MODES, OVERWATCH_SCHEDULE_PRESETS, MAX_HISTORY_REPORTS, MAX_ACTIVE_ALERTS, normalizeOverwatchSettings, recommendOverwatchSweepModel, inspectLiveToolEvent, runOverwatchSweep, runTaskOverwatchScan, computeNextOverwatchRun, describeOverwatchSchedule } from './overwatch.mjs';
import { DEFAULT_ADVISOR_SETTINGS, ADVISOR_MODES, MAX_PROPOSALS, MAX_DISMISSED, normalizeAdvisorSettings, runAdvisorAnalysis, applyAdvisorProposal } from './overseer-advisor.mjs';
import { DEFAULT_TRANSPARENCY_CONFIG, normalizeTransparencyConfig, buildTransparencySnapshot } from './prompt-transparency.mjs';
import { ROUTER_DOMAINS, DEFAULT_ROUTER_SETTINGS, normalizeRouterSettings, loadBenchmarkMatrix, classifyPromptDomain, routeUltraPlinian, buildDomainLeaderboards } from './ultra-router.mjs';
import { buildDomainMetacognition, detectModelFamily, forgeTaskMegaprompt, normalizeMetacognitionMode, shouldAutoForge } from './metacognition.mjs';
import { AGENT_ARCHETYPES, buildStarterRoster, computeAgentStats, computeXpLevel, detectExternalHarnesses, EXTERNAL_HARNESSES, normalizeFormation, normalizeRosterAgent, slugifyAgent, STARTER_FORMATIONS } from './conclave-roster.mjs';
import { replyOutcome } from './outcomes.mjs';
import { validatePermissionRules, derivePatternRule, insertTaskAllowRule, accessStance, DEFAULT_SAFE_PRESET, PERMISSION_PRESETS } from './permissions.mjs';
import { normalizeEffort } from './context-builder.mjs';
import { buildModelGroups } from './model-groups.mjs';
import { redactOutboundText, TELEMETRY_POLICY, DEFAULT_PRIVACY_SETTINGS, SECURITY_PROFILES, checkProviderPrivacyAllowed, classifyProviderZdr, normalizePrivacySettings, privacyPolicyTightened } from './privacy.mjs';
import { active, terminal, fault } from './runtime-helpers.mjs';
import { ownerRequest } from './permission-review.mjs';

/** What the agent is told once Overseer settles a step that was cut off. "Failed" is a judgement, not proof that nothing happened. */
function settledByOverseer(operation, resolution) {
  const previous = operation.result && typeof operation.result === 'object' ? operation.result : {};
  if (resolution === 'succeeded') {
    const { error, ...rest } = previous;
    return { ...rest, ok: true };
  }
  return { ...previous, ok: false, error: {
    code: 'INTERRUPTED_MAY_HAVE_RUN',
    message: 'This step was cut off. It may have partly or fully happened. Check the current state before you repeat it, and do not repeat it if it already took effect.',
  } };
}

const deniedNote = approval => approval.kind === 'helper_access'
  ? 'The owner keeps this chat on its own models. Continue yourself, or start a helper without naming a harness.'
  : 'The owner denied this tool call. Choose a different approach or explain what is blocked.';

export class RuntimeOverseerOpsMixin {
  _privacyFilteredProviders() {
    const settings = this.getPrivacy().settings;
    if (!settings.privateOnly && !settings.strictZdr && !settings.localOnly) return this.providers;
    const filtered = new Map();
    for (const [pid, provider] of this.providers.entries()) {
      if (checkProviderPrivacyAllowed(provider, settings).allowed) filtered.set(pid, provider);
    }
    return filtered;
  }
  getModelGroups({ sortBy = null, catalog = null } = {}) {
    const learning = this.getLearning();
    return buildModelGroups(this.providers, this.getPrivacy().settings, { sortBy, catalog, learning });
  }
  getOverseer() {
    const stored = this.store.getLocalState('overseerSettings', DEFAULT_OVERSEER_SETTINGS);
    let settings;
    try { settings = normalizeOverseerSettings(stored || DEFAULT_OVERSEER_SETTINGS); }
    catch { settings = { ...DEFAULT_OVERSEER_SETTINGS }; }
    const privacy = this.getPrivacy().settings;
    const providerMap = new Map();
    for (const p of this.providers.values()) {
      if (p && p.kind !== 'scripted' && p.available !== false && !p.closed) providerMap.set(p.id, p);
    }
    for (const p of (this.catalog?.cached?.() || [])) {
      if (p && !providerMap.has(p.id) && p.available !== false && !p.closed) providerMap.set(p.id, p);
    }
    const availableProviders = [...providerMap.values()]
      .map(p => {
        const posture = classifyProviderZdr(p);
        const gate = checkProviderPrivacyAllowed(p, privacy);
        const suit = scoreOverseerSuitability(p);
        return {
          id: p.id, label: p.label, model: p.model || null, kind: p.kind,
          zdr: posture, allowedByPolicy: gate.allowed,
          suitabilityScore: suit.score, recommended: suit.recommended, suitabilityTag: suit.tag
        };
      })
      .sort((a, b) => Number(b.allowedByPolicy) - Number(a.allowedByPolicy) || b.suitabilityScore - a.suitabilityScore || a.id.localeCompare(b.id));
    const selected = settings.providerId ? availableProviders.find(p => p.id === settings.providerId) || null : null;
    const backup = settings.backupProviderId ? availableProviders.find(p => p.id === settings.backupProviderId) || null : null;
    const effectiveId = settings.enabled ? this._resolveOverseer()?.provider?.id : null;
    const effectiveProvider = availableProviders.find(p => p.id === effectiveId) || null;
    const learning = this.getLearning();
    return {
      settings,
      postures: OVERSEER_POSTURES,
      ready: Boolean(effectiveProvider),
      effectiveProvider,
      selectedProvider: selected,
      backupProvider: backup,
      availableProviders,
      strategyStats: Array.isArray(learning?.strategyStats) ? learning.strategyStats.slice(0, 24) : [],
      refusalPatterns: Array.isArray(learning?.refusalPatterns) ? learning.refusalPatterns.slice(0, 32) : [],
      modelPreferences: learning?.modelPreferences || {}
    };
  }
  setModelPreference(providerId, signal, domain = null) {
    const learning = this.store.setModelPreference(providerId, signal, domain);
    return { modelPreferences: learning.modelPreferences || {}, domainElo: learning.domainElo || {} };
  }
  getBrowserSettings() {
    const stored = this.store.getLocalState('browser_settings', DEFAULT_BROWSER_SETTINGS);
    return normalizeBrowserSettings(stored, DEFAULT_BROWSER_SETTINGS);
  }
  updateBrowserSettings(patch = {}) {
    const next = normalizeBrowserSettings(patch, this.getBrowserSettings());
    this.store.setLocalState('browser_settings', next);
    if (!next.liveMirror) {
      this.broker?.browser?.stopAllScreencasts?.().catch(() => {});
    }
    return next;
  }
  async getBrowserInfo() {
    const settings = this.getBrowserSettings();
    const binary = await findChromiumBinary().catch(() => null);
    return { settings, chromiumAvailable: Boolean(binary) };
  }
  getRouterSettings() {
    const stored = this.store.getLocalState('router_settings', DEFAULT_ROUTER_SETTINGS);
    try { return normalizeRouterSettings(stored || DEFAULT_ROUTER_SETTINGS); }
    catch { return normalizeRouterSettings(DEFAULT_ROUTER_SETTINGS); }
  }
  updateRouterSettings(patch = {}) {
    const current = this.getRouterSettings();
    const next = normalizeRouterSettings(patch, current);
    this.store.setLocalState('router_settings', next);
    let autoDisabledOverseer = false;
    if (next.mode !== 'off') {
      const overseer = this.getOverseer()?.settings;
      if (overseer?.enabled) {
        this.updateOverseer({ enabled: false });
        autoDisabledOverseer = true;
      }
    }
    return { ...next, autoDisabledOverseer };
  }
  resetRouter() {
    this.store.setLocalState('router_settings', normalizeRouterSettings(DEFAULT_ROUTER_SETTINGS));
    this.store.resetDomainElo();
    return this.getRouterSettings();
  }
  async listRoutableCandidates(workspaceKind = 'conversation') {
    const privacy = this.getPrivacy().settings;
    const candidates = [];
    const seen = new Set();
    for (const p of this.providers.values()) {
      if (!p || p.kind === 'scripted' || p.available === false || p.closed) continue;
      if (!checkProviderPrivacyAllowed(p, privacy).allowed) continue;
      seen.add(p.id);
      candidates.push({ id: p.id, label: p.label, model: p.model, kind: p.kind, tier: p.tier, baseUrl: p.baseUrl, supportsFunctionCalling: p.modelMetadata?.supportsFunctionCalling !== undefined ? Boolean(p.modelMetadata.supportsFunctionCalling) : true, available: true });
    }
    if (workspaceKind === 'conversation' && this.catalog) {
      const catList = await this.catalog.list().catch(() => null);
      if (catList?.connected && Array.isArray(catList.models)) {
        for (const m of catList.models) {
          if (!m?.id || seen.has(m.id)) continue;
          const choice = this.catalog.get(m.id);
          if (!choice || !checkProviderPrivacyAllowed(choice, privacy).allowed) continue;
          seen.add(m.id);
          candidates.push({ id: m.id, label: m.label || m.model, model: m.model, kind: 'catalog', tier: choice.tier || 'standard', baseUrl: choice.baseUrl, supportsFunctionCalling: Boolean(choice.supportsFunctionCalling), available: true });
        }
      }
    }
    return candidates;
  }
  async previewUltraRoute({ objective = '', files = [], attachments = [], workspaceKind = 'conversation', settings = null, contextMode = 'unified', policy = null } = {}) {
    const candidates = await this.listRoutableCandidates(workspaceKind);
    const activeSettings = settings ? normalizeRouterSettings(settings, this.getRouterSettings()) : this.getRouterSettings();
    return routeUltraPlinian({
      objective,
      files,
      attachments,
      candidates,
      learning: this._learningForTask({ contextMode, policy }),
      settings: activeSettings
    });
  }
  async resolveTaskMetacognition({ objective = '', decision = null, providerId = null, effort = 'medium', workspaceKind = 'conversation', files = [], attachments = [], modeOverride = null, signal = null } = {}) {
    const routerSettings = this.getRouterSettings();
    const mode = normalizeMetacognitionMode(modeOverride ?? routerSettings.metacognition ?? 'smart');
    if (mode === 'off') return null;
    const text = String(objective || '').trim();
    if (!text) return null;
    const cls = decision?.domain
      ? { primaryDomain: decision.domain, secondaryDomain: decision.secondaryDomain || null, refusalRisk: decision.refusalRisk || 0 }
      : classifyPromptDomain(text, { files, attachments });
    const privacy = this.getPrivacy().settings;
    const isEligibleArchitect = (p) => Boolean(p && p.kind !== 'scripted' && p.available !== false && !p.closed && (typeof p.draft === 'function' || typeof p.turn === 'function') && checkProviderPrivacyAllowed(p, privacy).allowed);
    const rawTarget = providerId ? (this.providers.get(providerId) || this.catalog?.get?.(providerId) || null) : null;
    const targetProvider = isEligibleArchitect(rawTarget) ? rawTarget : null;
    const modelFamily = detectModelFamily(rawTarget || providerId || '');
    if (shouldAutoForge({ objective: text, domain: cls.primaryDomain, effort, isFirstTurn: true, mode })) {
      const overseer = this._resolveOverseer?.();
      const architect = (isEligibleArchitect(overseer?.provider) ? overseer.provider : null)
        || targetProvider
        || [...this.providers.values()].find(isEligibleArchitect)
        || null;
      return forgeTaskMegaprompt({
        objective: text,
        domain: cls.primaryDomain,
        modelFamily,
        targetProvider: rawTarget,
        architectProvider: architect,
        effort,
        workspaceKind,
        files,
        attachments,
        transparency: this.getTransparencyConfig(),
        signal,
        outbound: this.outboundOptions()
      });
    }
    return buildDomainMetacognition({
      domain: cls.primaryDomain,
      secondaryDomain: cls.secondaryDomain,
      refusalRisk: cls.refusalRisk,
      modelFamily,
      effort,
      workspaceKind,
      providerLabel: rawTarget?.label || providerId || null
    });
  }
  async forgeMetapromptPreview({ objective = '', domain = null, providerId = null, effort = 'medium', workspaceKind = 'conversation' } = {}) {
    const text = String(objective || '').trim();
    if (!text) throw fault('INVALID_MESSAGE', 'Provide a prompt to forge.');
    if (domain !== null && domain !== undefined && domain !== '' && !ROUTER_DOMAINS.some(d => d.id === domain)) {
      throw fault('INVALID_DOMAIN', `Unknown domain: ${String(domain).slice(0, 64)}`);
    }
    const privacy = this.getPrivacy().settings;
    const isEligibleArchitect = (p) => Boolean(p && p.kind !== 'scripted' && p.available !== false && !p.closed && (typeof p.draft === 'function' || typeof p.turn === 'function') && checkProviderPrivacyAllowed(p, privacy).allowed);
    const rawTarget = providerId ? (this.providers.get(providerId) || this.catalog?.get?.(providerId) || null) : null;
    const targetProvider = isEligibleArchitect(rawTarget) ? rawTarget : null;
    const overseer = this._resolveOverseer?.();
    const architect = (isEligibleArchitect(overseer?.provider) ? overseer.provider : null)
      || targetProvider
      || [...this.providers.values()].find(isEligibleArchitect)
      || null;
    return forgeTaskMegaprompt({
      objective: text,
      domain: domain || null,
      modelFamily: detectModelFamily(rawTarget || architect || ''),
      targetProvider: rawTarget,
      architectProvider: architect,
      effort,
      workspaceKind,
      transparency: this.getTransparencyConfig(),
      outbound: this.outboundOptions()
    });
  }
  async getConclaveRoster() {
    const [candidates, harnesses] = await Promise.all([
      this.listRoutableCandidates('conversation'),
      detectExternalHarnesses({ providers: this.providers, catalog: this.catalog }),
    ]);
    const routerSettings = this.getRouterSettings();
    const matrix = loadBenchmarkMatrix(routerSettings.customBenchmarks || {});
    const learning = this.getLearning();
    const byId = new Map(candidates.map(c => [c.id, c]));
    const harnessById = new Map(harnesses.map(h => [h.id, h]));

    const savedRaw = this.store.getLocalState('conclave_roster', []);
    const savedList = Array.isArray(savedRaw) ? savedRaw : [];
    const xpMap = this.store.getLocalState('conclave_agent_xp', {});
    const starters = buildStarterRoster(candidates, harnesses);
    const mergedMap = new Map();
    for (const s of starters) mergedMap.set(s.slug, s);
    for (const custom of savedList) {
      if (!custom?.slug) continue;
      mergedMap.set(custom.slug, { ...mergedMap.get(custom.slug), ...custom, custom: true });
    }

    const enrichAgent = (ag) => {
      const h = ag.harnessId ? harnessById.get(ag.harnessId) : null;
      const resolvedProvId = ag.providerId || h?.providerId || null;
      const cand = resolvedProvId ? (byId.get(resolvedProvId) || this.providers.get(resolvedProvId) || this.catalog?.get?.(resolvedProvId) || null) : null;
      const stats = computeAgentStats({
        candidate: cand,
        harnessId: ag.harnessId,
        primarySpecialty: ag.primarySpecialty,
        secondarySpecialty: ag.secondarySpecialty,
        matrix,
        learning
      });
      const xp = computeXpLevel(xpMap?.[ag.slug] || null);
      const engineLabel = cand?.label || (h ? h.name : ag.harnessCommand ? `CLI · ${ag.harnessCommand}` : 'Auto-Route Best Fit');
      const ready = Boolean(cand) || Boolean(h && (h.status === 'connected' || h.runnable)) || Boolean(!ag.providerId && !ag.harnessId && candidates.length > 0);
      return { ...ag, resolvedProviderId: resolvedProvId, engineLabel, ready, stats, xp };
    };

    const engines = candidates.slice(0, 60).map(c => ({
      id: c.id,
      label: c.label,
      model: c.model,
      kind: c.kind,
      tier: c.tier || 'standard',
      stats: computeAgentStats({ candidate: c, matrix, learning })
    }));

    return {
      agents: [...mergedMap.values()].map(enrichAgent),
      formations: this.getConclaveFormations(),
      harnesses,
      engines,
      archetypes: AGENT_ARCHETYPES,
      domains: ROUTER_DOMAINS
    };
  }
  recordConclaveAgentRun(rawSlug, { ok = true, durationMs = 0, mvp = false } = {}) {
    if (this.getPrivacy().settings?.ephemeralSession === true) {
      return computeXpLevel(null);
    }
    try {
      const slug = slugifyAgent(rawSlug || 'explore');
      const map = { ...(this.store.getLocalState('conclave_agent_xp', {}) || {}) };
      const cur = map[slug] || { runs: 0, wins: 0, mvps: 0, xp: 0, avgMs: 0, lastRunAt: null };
      const runs = (Number(cur.runs) || 0) + 1;
      const wins = (Number(cur.wins) || 0) + (ok ? 1 : 0);
      const mvps = (Number(cur.mvps) || 0) + (mvp ? 1 : 0);
      const xpGain = (ok ? 25 : 5) + (mvp ? 20 : 0);
      const prevAvg = Number(cur.avgMs) || 0;
      const dur = Math.max(0, Number(durationMs) || 0);
      const avgMs = prevAvg > 0 && dur > 0 ? Math.round((prevAvg * (runs - 1) + dur) / runs) : (dur || prevAvg);
      map[slug] = { runs, wins, mvps, xp: (Number(cur.xp) || 0) + xpGain, avgMs, lastRunAt: new Date().toISOString() };
      this.store.setLocalState('conclave_agent_xp', map);
      return computeXpLevel(map[slug]);
    } catch {
      return computeXpLevel(null);
    }
  }
  getConclaveLeaderboard() {
    return buildConclaveLeaderboard(this.getLearning(), this.providers);
  }
  crownRaceWinner(id, { winnerId = '', raceId = null } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(id);
    const cleanWinner = String(winnerId || '').trim();
    if (!cleanWinner) throw fault('INVALID_CROWN', 'Choose a contender to crown.');
    const events = this.getEvents(id);
    const targetEv = [...events].reverse().find(e =>
      e.type === 'model.response'
      && e.data?.scorecard
      && (!raceId || e.data.scorecard.raceId === raceId)
    );
    const sc = targetEv?.data?.scorecard || null;
    if (!sc) throw fault('RACE_NOT_FOUND', 'No Conclave race scorecard found for this conversation.');
    const contenderIds = [...new Set([
      ...(Array.isArray(sc.grades) ? sc.grades.map(g => g.providerId) : []),
      ...(Array.isArray(sc.outcomes) ? sc.outcomes.map(o => o.providerId) : []),
      sc.winnerId,
    ].filter(Boolean))];
    if (!contenderIds.includes(cleanWinner)) {
      throw fault('INVALID_CROWN', 'That model was not a contender in this Conclave race.');
    }
    const domain = sc.domain || task.routing?.domain || 'fast_general';
    const priorCrowns = events.filter(e => e.type === 'race.crowned' && (!sc.raceId || e.data?.raceId === sc.raceId));
    const latestCrown = priorCrowns.at(-1) || null;
    const beforeStats = providerDomainStats(this.getLearning(), domain, cleanWinner);
    const eloBefore = beforeStats?.elo ?? 1500;
    if (latestCrown?.data?.winnerId === cleanWinner) {
      return {
        ok: true,
        alreadyCrowned: true,
        raceId: sc.raceId || null,
        winnerId: cleanWinner,
        previousWinnerId: sc.winnerId || null,
        domain,
        eloBefore,
        eloAfter: eloBefore,
        delta: 0,
        tier: eloRankTier(eloBefore),
        source: 'owner',
      };
    }
    const isEphemeral = this.getPrivacy().settings?.ephemeralSession === true;
    const alreadyScoredElo = priorCrowns.length > 0;
    const opponents = contenderIds.filter(pid => pid !== cleanWinner);
    if (!isEphemeral && !alreadyScoredElo) {
      if (opponents.length) {
        for (const opponentId of opponents) {
          this.store.recordDomainOutcome({ domain, providerId: cleanWinner, opponentId, outcome: 'race_win', margin: 4 });
        }
      } else {
        this.store.recordDomainOutcome({ domain, providerId: cleanWinner, outcome: 'prefer' });
      }
    }
    const afterStats = providerDomainStats(this.getLearning(), domain, cleanWinner);
    const eloAfter = afterStats?.elo ?? eloBefore;
    const delta = eloAfter - eloBefore;
    const tier = eloRankTier(eloAfter);
    const payload = {
      raceId: sc.raceId || null,
      winnerId: cleanWinner,
      previousWinnerId: sc.winnerId || null,
      domain,
      eloBefore,
      eloAfter,
      delta,
      tier,
      source: 'owner',
    };
    this.store.appendEvent(id, 'race.crowned', payload);
    this._emitStream(id, { type: 'race.crowned', ...payload });
    return { ok: true, ...payload };
  }
  getConclaveFormations() {
    const savedRaw = this.store.getLocalState('conclave_formations', []);
    const saved = Array.isArray(savedRaw) ? savedRaw : [];
    const merged = new Map();
    for (const f of STARTER_FORMATIONS) merged.set(f.id, { ...f });
    for (const f of saved) {
      if (!f?.id) continue;
      merged.set(f.id, { ...merged.get(f.id), ...f, custom: true });
    }
    return [...merged.values()];
  }
  saveConclaveFormation(payload = {}) {
    const savedRaw = this.store.getLocalState('conclave_formations', []);
    const list = Array.isArray(savedRaw) ? [...savedRaw] : [];
    const targetId = slugifyAgent(payload.id || payload.name);
    const idx = list.findIndex(f => f?.id === targetId);
    const normalized = normalizeFormation(payload, idx >= 0 ? list[idx] : null);
    if (idx >= 0) list[idx] = normalized;
    else list.push(normalized);
    this.store.setLocalState('conclave_formations', list.slice(0, 24));
    return { ok: true, formation: normalized, formations: this.getConclaveFormations() };
  }
  deleteConclaveFormation(rawId) {
    const id = slugifyAgent(rawId);
    const savedRaw = this.store.getLocalState('conclave_formations', []);
    const list = Array.isArray(savedRaw) ? savedRaw : [];
    const next = list.filter(f => f?.id !== id);
    this.store.setLocalState('conclave_formations', next);
    return { ok: true, deleted: next.length !== list.length, id, formations: this.getConclaveFormations() };
  }
  async saveConclaveAgent(payload = {}) {
    const savedRaw = this.store.getLocalState('conclave_roster', []);
    const list = Array.isArray(savedRaw) ? [...savedRaw] : [];
    const targetSlug = slugifyAgent(payload.slug || payload.name);
    const existingIdx = list.findIndex(a => a?.slug === targetSlug);
    const normalized = normalizeRosterAgent(payload, existingIdx >= 0 ? list[existingIdx] : null);
    if (existingIdx >= 0) list[existingIdx] = normalized;
    else list.push(normalized);
    this.store.setLocalState('conclave_roster', list.slice(0, 48));
    const roster = await this.getConclaveRoster();
    const saved = roster.agents.find(a => a.slug === normalized.slug) || normalized;
    return { ok: true, agent: saved, roster };
  }
  async deleteConclaveAgent(rawSlug) {
    const slug = slugifyAgent(rawSlug);
    const savedRaw = this.store.getLocalState('conclave_roster', []);
    const list = Array.isArray(savedRaw) ? savedRaw : [];
    const next = list.filter(a => a?.slug !== slug);
    this.store.setLocalState('conclave_roster', next);
    const roster = await this.getConclaveRoster();
    return { ok: true, deleted: next.length !== list.length, slug, roster };
  }
  async previewConclaveStats({ providerId = null, harnessId = null, primarySpecialty = 'swe_coding', secondarySpecialty = 'math_reasoning' } = {}) {
    const candidates = await this.listRoutableCandidates('conversation');
    const routerSettings = this.getRouterSettings();
    const matrix = loadBenchmarkMatrix(routerSettings.customBenchmarks || {});
    const learning = this.getLearning();
    let cand = providerId ? (candidates.find(c => c.id === providerId) || this.providers.get(providerId) || this.catalog?.get?.(providerId) || null) : null;
    if (!cand && harnessId) {
      const h = EXTERNAL_HARNESSES.find(x => x.id === harnessId);
      if (h) {
        cand = candidates.find(c => (h.providerPrefix && c.id.startsWith(h.providerPrefix)) || (h.providerRegex && h.providerRegex.test(`${c.id} ${c.model || ''} ${c.label || ''}`))) || h.benchmarkProbe;
      }
    }
    const stats = computeAgentStats({ candidate: cand, harnessId, primarySpecialty, secondarySpecialty, matrix, learning });
    // Also suggest the strongest connected engine for these specialties!
    let bestEngine = null;
    if (candidates.length) {
      const ranked = candidates.map(c => ({
        id: c.id,
        label: c.label,
        overall: computeAgentStats({ candidate: c, primarySpecialty, secondarySpecialty, matrix, learning }).overall
      })).sort((a, b) => b.overall - a.overall);
      bestEngine = ranked[0] || null;
    }
    return { stats, bestEngine };
  }
  async getRouterState() {
    const settings = this.getRouterSettings();
    const candidates = await this.listRoutableCandidates('conversation');
    const learning = this.getLearning();
    const benchmarks = loadBenchmarkMatrix(settings.customBenchmarks);
    const leaderboards = buildDomainLeaderboards({ candidates, learning, settings });
    return {
      settings,
      domains: ROUTER_DOMAINS,
      benchmarks,
      leaderboards,
      domainElo: learning?.domainElo || {},
      candidateCount: candidates.length
    };
  }
  deleteRefusalPattern(signature = null) {
    const learning = this.store.deleteRefusalPattern(signature);
    return { refusalPatterns: learning.refusalPatterns || [] };
  }
  _overseerEvidence(id, task) {
    const events = this.getRecentEvents(id, 80);
    const toolTrace = [];
    const modifiedSet = new Set();
    // Seed ground-truth modified files from workingSummary, full task operations (not just last 80 events),
    // and adopted subagent paths so Overseer never falsely reports 0 modifiedFiles on long tasks.
    for (const item of task?.workingSummary?.modifiedFiles || []) {
      const p = typeof item === 'string' ? item : item?.path;
      if (p) modifiedSet.add(p);
    }
    const ops = typeof this.getOperations === 'function' ? this.getOperations(id) : [];
    for (const op of ops) {
      if (op?.status !== 'succeeded') continue;
      const res = op.result || {};
      if (res.ok === false || res.skipped) continue;
      if (['repo.write', 'repo.patch', 'repo.move', 'repo.copy', 'repo.delete'].includes(op.name)) {
        const p = res.path || res.to || op.args?.path || op.args?.to || null;
        if (p) modifiedSet.add(p);
      } else if (op.name === 'agent.adopt') {
        for (const p of [...(res.appliedPaths || []), ...(res.deletedPaths || [])]) {
          if (p) modifiedSet.add(p);
        }
      }
    }
    for (const ev of events) {
      if (ev.type === 'tool.completed') {
        const res = ev.data?.result || {};
        const ok = toolSucceeded(ev.data);
        const p = res.path || res.to || null;
        if (ok && p && ['repo.write', 'repo.patch', 'repo.move', 'repo.copy', 'repo.delete'].includes(ev.data?.name)) {
          modifiedSet.add(p);
        }
        toolTrace.push({
          tool: ev.data?.name || 'tool',
          ok,
          ...(res.skipped ? { skipped: true, code: res.code || res.error?.code } : {}),
          ...(Number.isInteger(res.exitCode) ? { exitCode: res.exitCode } : {}),
          ...(ev.data?.name === 'check.run' ? { status: res.status } : {}),
          ...(p ? { path: p } : {}),
          ...(res.error?.code ? { errorCode: res.error.code, error: String(res.error.message || '').slice(0, 140) } : {})
        });
      } else if (ev.type === 'subagent.adopted') {
        for (const p of [...(ev.data?.appliedPaths || []), ...(ev.data?.deletedPaths || [])]) {
          if (p) modifiedSet.add(p);
        }
      }
    }
    const priorStrategies = [...new Set((task?.routing?.attempts || []).map(a => a?.strategy).filter(Boolean))];
    return {
      recentToolTrace: toolTrace.slice(-10),
      modifiedFiles: [...modifiedSet].slice(0, 20),
      priorStrategies
    };
  }
  _overseerCandidateBriefs(task) {
    const ids = Array.isArray(task?.providers) ? task.providers : [];
    return ids.map(pid => {
      const p = this.providers.get(pid) || this.catalog?.get?.(pid);
      return { id: pid, label: p?.label || pid, excluded: !p || p.available === false || p.closed ? 'unavailable' : null };
    });
  }
  async consultOverseer(id, { question = '' } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(id);
    const overseer = this._resolveOverseer();
    if (!overseer) {
      throw Object.assign(new Error('Overseer is not enabled or no privacy-allowed Overseer model is available.'), { code: 'OVERSEER_UNAVAILABLE', status: 400 });
    }
    const ev = this._overseerEvidence(id, task);
    const ac = new AbortController();
    let abortSet = this._vizAborts.get(id);
    if (!abortSet) { abortSet = new Set(); this._vizAborts.set(id, abortSet); }
    abortSet.add(ac);
    let advice;
    try {
      advice = await coachTrajectory({
        provider: overseer.provider,
        backupProviders: overseer.backupProviders,
        task,
        question: String(question || '').slice(0, 600),
        candidates: this._overseerCandidateBriefs(task),
        failingChecks: (task.routing?.probeProgress?.failing || task.verification?.checks?.filter(c => c.status !== 'pass') || []).slice(0, 8),
        recentToolTrace: ev.recentToolTrace,
        modifiedFiles: ev.modifiedFiles,
        customInstructions: overseer.settings.customInstructions,
        signal: ac.signal,
        ...this.outboundOptions()
      });
    } finally {
      abortSet.delete(ac);
      if (!abortSet.size) this._vizAborts.delete(id);
    }
    if (this.closed || ac.signal.aborted) throw fault('ABORTED', 'Overseer consultation cancelled.');
    if (!advice.ok) {
      throw Object.assign(new Error(advice.error || 'Overseer consultation failed.'), { code: advice.blocked ? 'PRIVACY_BLOCKED' : 'OVERSEER_FAILED', status: advice.blocked ? 403 : 502 });
    }
    this.getTask(id);
    const updated = this.store.updateTask(id, current => {
      current.routing ||= {};
      if (advice.guidance) {
        current.routing.overseerGuidance = advice.guidance;
        current.routing.overseerGuidanceStickyOnce = true;
      }
      if (advice.recommendedEffort) current.effort = normalizeEffort(advice.recommendedEffort);
      current.routing.lastOverseerCoachCall = current.calls || 0;
      return current;
    }, 'overseer.coached', {
      overseerId: advice.providerId || overseer.provider.id,
      ...(advice.failoverFrom ? { failoverFrom: advice.failoverFrom } : {}),
      manual: true,
      status: advice.status,
      diagnosis: advice.diagnosis,
      guidance: advice.guidance || null,
      reason: advice.reason,
      nextActions: advice.nextActions,
      recommendedProviderId: advice.recommendedProviderId,
      recommendedEffort: advice.recommendedEffort,
      hasGuidance: Boolean(advice.guidance)
    });
    return { ok: true, advice, task: updated };
  }
  _resolveOverseerForWorker(workerProviderId, { allowSameModel = false } = {}) {
    const overseer = this._resolveOverseer();
    if (!overseer) return null;
    const all = [overseer.provider, ...(overseer.backupProviders || [])].filter(Boolean);
    const distinct = all.filter(p => p.id !== workerProviderId);
    if (distinct.length) {
      return { settings: overseer.settings, provider: distinct[0], backupProviders: distinct.slice(1) };
    }
    return allowSameModel ? overseer : null;
  }
  _resolveConsensusReviewers() {
    const { settings } = this.getOverseer();
    if (!settings?.enabled || !settings?.consensusEnabled) return null;
    const privacy = this.getPrivacy().settings;
    const wantedIds = Array.isArray(settings.consensusModels) && settings.consensusModels.length
      ? settings.consensusModels
      : [settings.providerId, settings.backupProviderId].filter(Boolean);
    const reviewers = [];
    const seen = new Set();
    for (const pid of wantedIds) {
      if (!pid || seen.has(pid)) continue;
      const p = this.providers.get(pid) || this.catalog?.get?.(pid);
      if (!p || p.available === false) continue;
      if (!checkProviderPrivacyAllowed(p, privacy).allowed) continue;
      seen.add(pid);
      reviewers.push(p);
    }
    if (!reviewers.length) return null;
    return { settings, reviewers };
  }
  updateOverseer(patch = {}) {
    const current = this.getOverseer().settings;
    const next = normalizeOverseerSettings(patch, current);
    this.store.setLocalState('overseerSettings', next);
    this._autoPermissionCache?.clear();
    return this.getOverseer();
  }
  getOverwatch() {
    const stored = this.store.getLocalState('overwatchSettings', DEFAULT_OVERWATCH_SETTINGS);
    let settings;
    try { settings = normalizeOverwatchSettings(stored || DEFAULT_OVERWATCH_SETTINGS); }
    catch { settings = { ...DEFAULT_OVERWATCH_SETTINGS }; }
    const history = this.store.getLocalState('overwatchHistory', []);
    const alerts = this.store.getLocalState('overwatchAlerts', []);
    let nextSweepAt = this.store.getLocalState('overwatchNextRunAt', null);
    if (settings.mode === 'off') {
      nextSweepAt = null;
    } else if (!nextSweepAt || !Number.isFinite(Date.parse(nextSweepAt))) {
      nextSweepAt = computeNextOverwatchRun(settings);
      if (nextSweepAt && !this.getPrivacy().settings.ephemeralSession) {
        this.store.setLocalState('overwatchNextRunAt', nextSweepAt);
      }
    }
    const cleanHistory = Array.isArray(history) ? history : [];
    const cleanAlerts = Array.isArray(alerts) ? alerts : [];
    const lastReport = cleanHistory[0] || null;
    const privacy = this.getPrivacy().settings;
    const sweepCandidates = [...this.providers.values()]
      .filter(p => p && p.kind !== 'scripted' && p.available !== false && !p.closed && checkProviderPrivacyAllowed(p, privacy).allowed);
    const recommendedSweep = recommendOverwatchSweepModel(sweepCandidates);
    const pinnedSweep = settings.sweepProviderId
      ? (sweepCandidates.find(p => p.id === settings.sweepProviderId) || this.selectedProvider(settings.sweepProviderId, 'conversation'))
      : null;
    const resolvedSweep = (pinnedSweep && checkProviderPrivacyAllowed(pinnedSweep, privacy).allowed ? pinnedSweep : null)
      || recommendedSweep
      || this._resolveOverseer()?.provider
      || null;
    return {
      settings,
      modes: OVERWATCH_MODES,
      presets: OVERWATCH_SCHEDULE_PRESETS,
      scheduleLabel: describeOverwatchSchedule(settings.schedule),
      nextSweepAt,
      running: Boolean(this._overwatchSweepRunning),
      recommendedSweepProviderId: recommendedSweep?.id || null,
      recommendedSweepLabel: recommendedSweep?.label || recommendedSweep?.model || null,
      resolvedSweepProviderId: resolvedSweep?.id || null,
      resolvedSweepLabel: resolvedSweep?.label || resolvedSweep?.model || null,
      availableSweepModels: sweepCandidates.slice(0, 60).map(p => ({ id: p.id, label: p.label || p.model || p.id, model: p.model || p.id })),
      lastReport,
      history: cleanHistory.slice(0, 10),
      activeAlerts: cleanAlerts.slice(0, 25),
      alertCount: cleanAlerts.length,
    };
  }
  _resolveOverwatchSweepOverseer(settings) {
    const baseOverseer = this._resolveOverseer();
    if (!baseOverseer && !settings?.sweepProviderId) return null;
    const privacy = this.getPrivacy().settings;
    const sweepCandidates = [...this.providers.values()]
      .filter(p => p && p.kind !== 'scripted' && p.available !== false && !p.closed && checkProviderPrivacyAllowed(p, privacy).allowed);
    let chosen = null;
    if (settings?.sweepProviderId) {
      const pinned = sweepCandidates.find(p => p.id === settings.sweepProviderId) || this.selectedProvider(settings.sweepProviderId, 'conversation');
      if (pinned && pinned.available !== false && !pinned.closed && checkProviderPrivacyAllowed(pinned, privacy).allowed) {
        chosen = pinned;
      }
    }
    if (!chosen) chosen = recommendOverwatchSweepModel(sweepCandidates);
    if (!chosen) return baseOverseer;
    const backups = [];
    if (baseOverseer?.provider && baseOverseer.provider.id !== chosen.id) backups.push(baseOverseer.provider);
    for (const b of (baseOverseer?.backupProviders || [])) {
      if (b && b.id !== chosen.id && !backups.some(x => x.id === b.id)) backups.push(b);
    }
    return {
      provider: chosen,
      backupProviders: backups,
      settings: baseOverseer?.settings || DEFAULT_OVERSEER_SETTINGS,
    };
  }
  updateOverwatch(patch = {}) {
    const current = this.getOverwatch().settings;
    const next = normalizeOverwatchSettings(patch, current);
    this.store.setLocalState('overwatchSettings', next);
    const nextSweepAt = computeNextOverwatchRun(next);
    this.store.setLocalState('overwatchNextRunAt', nextSweepAt);
    return this.getOverwatch();
  }
  clearOverwatchAlerts({ includeHistory = false } = {}) {
    this.store.setLocalState('overwatchAlerts', []);
    if (includeHistory) this.store.setLocalState('overwatchHistory', []);
    return this.getOverwatch();
  }
  _checkActiveOverwatch(task, toolName, args, result, ok) {
    try {
      const stored = this.store.getLocalState('overwatchSettings', DEFAULT_OVERWATCH_SETTINGS);
      const settings = normalizeOverwatchSettings(stored || DEFAULT_OVERWATCH_SETTINGS);
      if (settings.mode !== 'active') return { findings: [], pauseTask: false };
      const sevRank = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
      const findings = inspectLiveToolEvent({ task, toolName, args, result, ok })
        .sort((a, b) => (sevRank[b.severity] ?? 0) - (sevRank[a.severity] ?? 0));
      if (!findings.length) return { findings: [], pauseTask: false };
      if (!this.getPrivacy().settings.ephemeralSession) {
        const existing = this.store.getLocalState('overwatchAlerts', []);
        const next = [...findings, ...(Array.isArray(existing) ? existing : [])].slice(0, MAX_ACTIVE_ALERTS);
        this.store.setLocalState('overwatchAlerts', next);
      }
      if (task?.id) {
        this.store.appendEvent(task.id, 'overwatch.alert', {
          count: findings.length,
          highestSeverity: findings[0].severity,
          findings: findings.slice(0, 5),
        });
      }
      const criticalFinding = findings.find(f => f.severity === 'critical') || null;
      return {
        findings,
        criticalFinding,
        pauseTask: Boolean(settings.pauseOnCritical && criticalFinding),
      };
    } catch {
      return { findings: [], pauseTask: false };
    }
  }
  async runOverwatchSweepNow({ trigger = 'manual', signal } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    if (this._overwatchSweepRunning) {
      throw fault('OVERWATCH_BUSY', 'An Overwatch security sweep is already running.');
    }
    this._overwatchSweepRunning = true;
    const burnEpoch = this._burnEpoch;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    this._bgSweepControllers.add(ctrl);
    try {
      const { settings } = this.getOverwatch();
      const { privacy, onOutbound, extraSecrets } = this.outboundOptions();
      const overseer = settings.useOverseerLlm ? this._resolveOverwatchSweepOverseer(settings) : null;
      const report = await runOverwatchSweep({
        store: this.store,
        runtime: this,
        dataDir: this.store.dataDir,
        ...(this._overwatchHomeDir ? { homeDir: this._overwatchHomeDir } : {}),
        settings,
        overseer,
        trigger,
        privacy,
        onOutbound,
        extraSecrets,
        signal: ctrl.signal,
      });
      if (this.closed || ctrl.signal.aborted || this._burnEpoch !== burnEpoch) return { ok: false, closed: true, report };
      if (!this.getPrivacy().settings.ephemeralSession) {
        const prev = this.store.getLocalState('overwatchHistory', []);
        const nextHistory = [report, ...(Array.isArray(prev) ? prev : [])].slice(0, MAX_HISTORY_REPORTS);
        this.store.setLocalState('overwatchHistory', nextHistory);
        const freshOw = this.getOverwatch().settings;
        if (freshOw.mode !== 'off') {
          this.store.setLocalState('overwatchNextRunAt', computeNextOverwatchRun(freshOw));
        }
      }
      return { ok: true, report, overwatch: this.getOverwatch() };
    } finally {
      this._bgSweepControllers.delete(ctrl);
      if (signal) signal.removeEventListener('abort', onAbort);
      this._overwatchSweepRunning = false;
    }
  }
  async runTaskOverwatchScanNow(taskId, { trigger = 'task_scan', signal } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const cleanId = String(taskId || '').trim();
    if (!cleanId) throw fault('INVALID_TASK', 'taskId is required.');
    const task = this.store.getTask(cleanId);
    if (!task) throw fault('TASK_NOT_FOUND', `Task not found: ${cleanId}`, 404);
    if (this._overwatchSweepRunning) {
      throw fault('OVERWATCH_BUSY', 'An Overwatch scan is already running.');
    }
    this._overwatchSweepRunning = true;
    const burnEpoch = this._burnEpoch;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    this._bgSweepControllers.add(ctrl);
    try {
      const { settings } = this.getOverwatch();
      const { privacy, onOutbound, extraSecrets } = this.outboundOptions();
      const overseer = settings.useOverseerLlm ? this._resolveOverwatchSweepOverseer(settings) : null;
      const report = await runTaskOverwatchScan({
        task,
        store: this.store,
        runtime: this,
        settings,
        overseer,
        trigger,
        privacy,
        onOutbound,
        extraSecrets,
        signal: ctrl.signal,
      });
      if (this.closed || ctrl.signal.aborted || this._burnEpoch !== burnEpoch) return { ok: false, closed: true, report };
      const ephemeral = this.getPrivacy().settings.ephemeralSession === true;
      if (!ephemeral) {
        const prev = this.store.getLocalState('overwatchHistory', []);
        const nextHistory = [report, ...(Array.isArray(prev) ? prev : [])].slice(0, MAX_HISTORY_REPORTS);
        this.store.setLocalState('overwatchHistory', nextHistory);
      }
      const owState = this.getOverwatch();
      if (ephemeral) {
        owState.lastReport = report;
        owState.history = [report, ...(Array.isArray(owState.history) ? owState.history : [])].slice(0, 10);
      }
      return { ok: true, report, overwatch: owState };
    } finally {
      this._bgSweepControllers.delete(ctrl);
      if (signal) signal.removeEventListener('abort', onAbort);
      this._overwatchSweepRunning = false;
    }
  }
  async checkScheduledOverwatchTick(now = new Date()) {
    if (this.closed || this._overwatchSweepRunning) return null;
    if (this.getPrivacy().settings.ephemeralSession === true) return null;
    const ow = this.getOverwatch();
    if (ow.settings.mode === 'off' || !ow.nextSweepAt) return null;
    const dueMs = Date.parse(ow.nextSweepAt);
    if (!Number.isFinite(dueMs) || now.getTime() < dueMs) return null;
    return await this.runOverwatchSweepNow({ trigger: 'scheduled' });
  }
  getAdvisor() {
    const stored = this.store.getLocalState('advisorSettings', DEFAULT_ADVISOR_SETTINGS);
    let settings;
    try { settings = normalizeAdvisorSettings(stored || DEFAULT_ADVISOR_SETTINGS); }
    catch { settings = { ...DEFAULT_ADVISOR_SETTINGS }; }
    const rawProposals = this.store.getLocalState('advisorProposals', []);
    const proposals = Array.isArray(rawProposals) ? rawProposals.slice(0, MAX_PROPOSALS) : [];
    const lastAnalysis = this.store.getLocalState('advisorLastAnalysis', null);
    const openProposals = proposals.filter(p => p && p.status === 'open');
    return {
      settings,
      modes: ADVISOR_MODES,
      running: Boolean(this._advisorRunning),
      openCount: openProposals.length,
      lastAnalysis,
      proposals,
    };
  }
  updateAdvisor(patch = {}) {
    const current = this.getAdvisor().settings;
    const next = normalizeAdvisorSettings(patch, current);
    this.store.setLocalState('advisorSettings', next);
    return this.getAdvisor();
  }
  async analyzeAdvisorNow({ focusTaskId = null, trigger = 'manual', signal } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    if (this._advisorRunning) {
      throw fault('ADVISOR_BUSY', 'An Overseer Advisor analysis is already running.');
    }
    this._advisorRunning = true;
    const burnEpoch = this._burnEpoch;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    this._bgSweepControllers.add(ctrl);
    try {
      const { settings, proposals: existingProposals } = this.getAdvisor();
      const dismissedKeys = this.store.getLocalState('advisorDismissed', []);
      const { privacy, getPrivacy, onOutbound, extraSecrets } = this.outboundOptions();
      const overseer = settings.useOverseerLlm ? this._resolveOverseer() : null;
      const analysis = await runAdvisorAnalysis({
        store: this.store,
        runtime: this,
        settings,
        overseer,
        dismissedKeys: Array.isArray(dismissedKeys) ? dismissedKeys : [],
        existingProposals,
        focusTaskId,
        trigger,
        privacy,
        getPrivacy,
        onOutbound,
        extraSecrets,
        signal: ctrl.signal,
      });
      if (this.closed || ctrl.signal.aborted || this._burnEpoch !== burnEpoch) return { ok: false, closed: true, analysis };
      this._advisorTasksSinceRun = 0;
      const isEphemeralNow = this.getPrivacy().settings.ephemeralSession === true;
      // Re-read current state after await so concurrent apply/dismiss actions are never overwritten
      const latestDismissed = new Set(Array.isArray(this.store.getLocalState('advisorDismissed', [])) ? this.store.getLocalState('advisorDismissed', []) : []);
      const latestStored = Array.isArray(this.store.getLocalState('advisorProposals', [])) ? this.store.getLocalState('advisorProposals', []) : [];
      const latestAppliedByFp = new Map(latestStored.filter(p => p?.status === 'applied').map(p => [p.fingerprint, p]));
      const reconciled = [];
      const seenFp = new Set();
      for (const p of (analysis.proposals || [])) {
        if (!p || latestDismissed.has(p.fingerprint) || seenFp.has(p.fingerprint)) continue;
        seenFp.add(p.fingerprint);
        const appliedVersion = latestAppliedByFp.get(p.fingerprint);
        reconciled.push(appliedVersion || p);
      }
      for (const p of latestStored) {
        if (!p || latestDismissed.has(p.fingerprint) || seenFp.has(p.fingerprint)) continue;
        seenFp.add(p.fingerprint);
        reconciled.push(p);
      }
      const finalProposals = reconciled.slice(0, MAX_PROPOSALS);
      analysis.proposals = finalProposals;
      if (!isEphemeralNow) {
        this.store.setLocalState('advisorProposals', finalProposals);
        this.store.setLocalState('advisorLastAnalysis', {
          ranAt: analysis.ranAt,
          trigger: analysis.trigger,
          durationMs: analysis.durationMs,
          providerId: analysis.providerId,
          headline: analysis.headline,
          newCount: analysis.newCount,
          signalsSummary: analysis.signalsSummary,
        });
      }
      if (!isEphemeralNow && trigger === 'interject' && focusTaskId && analysis.newCount > 0) {
        const top = finalProposals.find(p => p.status === 'open');
        if (top) {
          try {
            this.store.appendEvent(focusTaskId, 'advisor.interjection', {
              proposalId: top.id,
              kind: top.kind,
              impact: top.impact,
              title: top.title,
              rationale: top.rationale,
            });
          } catch {}
        }
      }
      return { ok: true, analysis, advisor: this.getAdvisor() };
    } finally {
      this._bgSweepControllers.delete(ctrl);
      if (signal) signal.removeEventListener('abort', onAbort);
      this._advisorRunning = false;
    }
  }
  async applyAdvisorProposalById(proposalId) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    if (this.getPrivacy().settings.ephemeralSession === true) {
      throw Object.assign(new Error('Ephemeral / Burn Bag mode is active — applying persistent Advisor changes is paused.'), { status: 403, code: 'EPHEMERAL_SESSION' });
    }
    if (this._advisorApplyingIds.has(proposalId)) {
      throw Object.assign(new Error('This Advisor proposal is already being applied.'), { status: 409, code: 'PROPOSAL_BUSY' });
    }
    const proposals = this.store.getLocalState('advisorProposals', []);
    const list = Array.isArray(proposals) ? [...proposals] : [];
    const idx = list.findIndex(p => p && p.id === proposalId);
    if (idx < 0) throw Object.assign(new Error('Advisor proposal not found.'), { status: 404, code: 'PROPOSAL_NOT_FOUND' });
    const target = list[idx];
    if (target.status === 'applied') {
      return { ok: true, result: { applied: true, alreadyApplied: true, detail: 'Proposal was already applied.' }, advisor: this.getAdvisor() };
    }
    const burnEpoch = this._burnEpoch;
    this._advisorApplyingIds.add(proposalId);
    try {
      const result = await applyAdvisorProposal({ proposal: target, runtime: this, dataDir: this.store.dataDir, extraSecrets: this.outboundOptions().extraSecrets });
      if (this.closed || this._burnEpoch !== burnEpoch || this.getPrivacy().settings.ephemeralSession === true) {
        return { ok: false, closed: true, result };
      }
      const freshProposals = this.store.getLocalState('advisorProposals', []);
      const freshList = Array.isArray(freshProposals) ? [...freshProposals] : [];
      const freshIdx = freshList.findIndex(p => p && p.id === proposalId);
      if (freshIdx >= 0) {
        freshList[freshIdx] = { ...freshList[freshIdx], status: 'applied', appliedAt: new Date().toISOString() };
        this.store.setLocalState('advisorProposals', freshList);
      }
      return { ok: true, result, advisor: this.getAdvisor() };
    } finally {
      this._advisorApplyingIds.delete(proposalId);
    }
  }
  dismissAdvisorProposalById(proposalId) {
    if (this.getPrivacy().settings.ephemeralSession === true) {
      throw Object.assign(new Error('Ephemeral / Burn Bag mode is active — persistent Advisor state changes are paused.'), { status: 403, code: 'EPHEMERAL_SESSION' });
    }
    const proposals = this.store.getLocalState('advisorProposals', []);
    const list = Array.isArray(proposals) ? [...proposals] : [];
    const idx = list.findIndex(p => p && p.id === proposalId);
    if (idx < 0) throw Object.assign(new Error('Advisor proposal not found.'), { status: 404, code: 'PROPOSAL_NOT_FOUND' });
    const target = list[idx];
    const dismissed = this.store.getLocalState('advisorDismissed', []);
    const nextDismissed = [...new Set([target.fingerprint, ...(Array.isArray(dismissed) ? dismissed : [])].filter(Boolean))].slice(0, MAX_DISMISSED);
    this.store.setLocalState('advisorDismissed', nextDismissed);
    list.splice(idx, 1);
    this.store.setLocalState('advisorProposals', list);
    return { ok: true, advisor: this.getAdvisor() };
  }
  _maybeTriggerAutoAdvisor(taskId) {
    if (this.closed || this._advisorRunning) return;
    if (this.getPrivacy().settings.ephemeralSession === true) return;
    const overseerCfg = this.getOverseer?.()?.settings;
    if (!overseerCfg?.enabled) return;
    const { settings } = this.getAdvisor();
    if (settings.mode === 'off') return;
    const task = this.store.getTask(taskId);
    if (!task || task.fixtureId || task.crewMember || task.importedFrom) return;
    if (task.dreamCycle || task.scheduleId || task.autopilotGoalId || /^You are running \*?\*?Dream Mode/i.test(String(task.objective || '').trim())) return;
    this._advisorTasksSinceRun += 1;
    if (settings.mode === 'interject') {
      const events = this.store.getRecentEvents(taskId, 60);
      const toolErrors = events.filter(e => e.type === 'tool.completed' && (e.data?.result?.ok === false || e.data?.status === 'failed')).length;
      const hadFriction = Number(task.recoveries || 0) >= 1 || toolErrors >= 2;
      if (hadFriction) {
        this.analyzeAdvisorNow({ focusTaskId: taskId, trigger: 'interject' }).catch(() => {});
        return;
      }
    }
    if (this._advisorTasksSinceRun >= (settings.minTasksBetweenAutoRuns || 3)) {
      this.analyzeAdvisorNow({ focusTaskId: taskId, trigger: 'digest' }).catch(() => {});
    }
  }
  _resolveOverseer() {
    const stored = this.store.getLocalState('overseerSettings', DEFAULT_OVERSEER_SETTINGS);
    let settings;
    try { settings = normalizeOverseerSettings(stored || DEFAULT_OVERSEER_SETTINGS); }
    catch { return null; }
    if (!settings.enabled || !settings.providerId) return null;
    const privacy = this.getPrivacy().settings;
    const isUsable = p => p && p.kind !== 'scripted' && p.available !== false && !p.closed && checkProviderPrivacyAllowed(p, privacy).allowed;
    const resolveCandidate = id => (id ? (this.providers.get(id) || this.catalog?.get?.(id) || null) : null);
    const primary = resolveCandidate(settings.providerId);
    const explicitBackup = resolveCandidate(settings.backupProviderId);
    // Only an explicitly selected backup may receive the review payload.
    const chain = [primary, explicitBackup].filter(isUsable);
    if (!chain.length) return null;
    return { settings, provider: chain[0], backupProviders: chain.slice(1) };
  }
  async reportRefusal(id, { message } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(id);
    if (task.crewMember) throw fault('CREW_MEMBER', 'Control crew workers through their parent conversation.');
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot be recovered.');
    this.crew.assertIdle(id);
    if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    if (active.has(task.status) || this.runs.has(id) || this.broker.locks.has(id)) throw fault('TASK_RUNNING', 'Wait for the current turn to finish before flagging a refusal.');
    const needsCatalog = [...(task.providers || []), ...(task.answerRace?.models || []), ...(task.answerRace?.judge ? [task.answerRace.judge] : [])].some(pid => isCatalogModel(pid));
    if (needsCatalog && this.catalog?.list) await this.catalog.list().catch(() => {});
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const liveTask = this.getTask(id);
    if (liveTask.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot be recovered.');
    this.crew.assertIdle(id);
    if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    if (active.has(liveTask.status) || this.runs.has(id) || this.broker.locks.has(id)) throw fault('TASK_RUNNING', 'Wait for the current turn to finish before flagging a refusal.');
    const provider = this.selectedProvider(task.providerId, task.workspaceKind);
    const providerKey = providerIdentity(task.providerId, provider || {});
    if (this._allowsTaskLearning(task)) {
      this.store.recordLearning(`${id}:${task.contractVersion || 1}:owner_refusal:${task.calls}:${providerKey}`, [{
        providerId: task.providerId,
        providerKey,
        category: 'content_restriction',
        outcome: 'failure'
      }]);
      const latestText = this.store.latestModelResponse(id)?.text;
      const sig = extractDeclineSignature(latestText);
      if (sig) this.store.recordRefusalPattern({ signature: sig, source: 'owner_reported', providerId: task.providerId });
      this._recordHyperTunerSignal(id, 'user_refusal');
    }
    const prepared = this.store.updateTask(id, current => {
      current.epoch += 1;
      current.status = 'running';
      current.blocker = null;
      current.completionKind = null;
      delete current.completedAt;
      delete current.replyOutcome;
      if (current.policy?.mode === 'ask') current.policy = { ...current.policy, mode: 'adaptive' };
      if ((current.policy?.maxAttempts || 0) <= current.recoveries) {
        current.policy = { ...current.policy, maxAttempts: Math.min(100, current.recoveries + 3) };
      }
      if ((current.policy?.maxCalls || 0) <= current.calls) {
        current.policy = { ...current.policy, maxCalls: Math.min(100000, current.calls + 750) };
      }
      return current;
    }, 'owner.refusal_reported', { providerId: task.providerId, reason: String(message || 'Owner flagged response as an over-refusal.').slice(0, 400) });
    const controller = new AbortController();
    const entry = { controller, promise: null };
    this.runs.set(id, entry);
    const runPromise = (async () => {
      try {
        await this._recover(id, prepared.epoch, {
          code: 'CONTENT_RESTRICTION',
          kind: 'refusal',
          source: 'owner_reported',
          message: String(message || 'Owner flagged previous response as an over-refusal; switching model or reframing.').slice(0, 500),
          retryable: true
        }, controller.signal);
      } catch (err) {
        if (!this.closed) {
          try {
            this.store.updateTask(id, current => {
              if (current.epoch === prepared.epoch && (current.status === 'running' || current.status === 'recovering')) current.status = 'paused';
              return current;
            });
          } catch {}
        }
        throw err;
      }
      if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
      const after = this.getTask(id);
      if (after.epoch === prepared.epoch && (after.status === 'recovering' || after.status === 'running')) {
        return this.store.updateTask(id, current => {
          if (current.epoch === prepared.epoch && (current.status === 'recovering' || current.status === 'running')) current.status = 'queued';
          return current;
        });
      }
      return after;
    })();
    entry.promise = runPromise.catch(() => null);
    try {
      return await runPromise;
    } finally {
      if (this.runs.get(id) === entry) this.runs.delete(id);
    }
  }
  getPrivacy() {
    const stored = this.store.getLocalState('privacySettings', DEFAULT_PRIVACY_SETTINGS);
    let settings;
    try { settings = normalizePrivacySettings(stored || DEFAULT_PRIVACY_SETTINGS); }
    catch { settings = { ...DEFAULT_PRIVACY_SETTINGS }; }
    const providers = [...this.providers.values()].map(provider => {
      const gate = checkProviderPrivacyAllowed(provider, settings);
      const posture = gate.posture;
      return {
        ...posture,
        postureLabel: posture.label,
        id: provider.id,
        label: provider.label,
        kind: provider.kind,
        tier: provider.tier || 'standard',
        available: provider.available !== false,
        allowedByPolicy: gate.allowed
      };
    });
    return {
      telemetry: TELEMETRY_POLICY,
      profiles: SECURITY_PROFILES,
      settings,
      providers,
      audit: this.outboundAudit.list()
    };
  }
  outboundOptions() {
    return {
      privacy: this.getPrivacy().settings,
      getPrivacy: () => this.getPrivacy().settings,
      policySignal: this._privacyController.signal,
      extraSecrets: this.outboundSecrets(),
      onOutbound: entry => {
        if (!entry || typeof entry !== 'object') return;
        const { requestSnapshot, ...auditEntry } = entry;
        this.outboundAudit.record(auditEntry);
        if (requestSnapshot && typeof requestSnapshot === 'object') {
          this._lastOutboundRequest = requestSnapshot;
          if (!this._lastOutboundRequests) this._lastOutboundRequests = new Map();
          const key = requestSnapshot.taskId || entry.taskId;
          if (key) {
            this._lastOutboundRequests.delete(key);
            this._lastOutboundRequests.set(key, requestSnapshot);
            while (this._lastOutboundRequests.size > 32) {
              const oldest = this._lastOutboundRequests.keys().next().value;
              this._lastOutboundRequests.delete(oldest);
            }
          }
        }
      },
    };
  }
  getLastOutboundRequest(taskId = null) {
    if (taskId) return this._lastOutboundRequests?.get(taskId) || null;
    return this._lastOutboundRequest || null;
  }
  async updatePrivacy(patch = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const current = this.getPrivacy().settings;
    const next = normalizePrivacySettings(patch, current);
    this.store.setLocalState('privacySettings', next);
    this._autoPermissionCache?.clear();
    const appliedProfileKey = patch?.applyProfile !== undefined ? String(patch.applyProfile).trim().toLowerCase() : null;
    const appliedPreset = appliedProfileKey && SECURITY_PROFILES[appliedProfileKey]?.permissionPreset;
    if (appliedPreset && PERMISSION_PRESETS[appliedPreset]) {
      this.updateGlobalPermissions([...PERMISSION_PRESETS[appliedPreset]]);
    }
    if (privacyPolicyTightened(current, next)) {
      // Revoke the old policy before awaiting anything. Existing requests keep
      // this signal through retries; new requests capture the new policy.
      this.broker.projectConnections?.revoke();
      this._conclavePlanUsage = null;
      this._conclavePlanUsageAt = 0;
      this._privacyController.abort();
      this._privacyController = new AbortController();
      const reason = 'Paused because privacy restrictions changed. Resume to use the new policy.';
      this.autopilot?.pauseAll?.(reason);
      for (const ctrl of this._bgSweepControllers) ctrl.abort();
      for (const id of new Set([...this._sidecars.keys(), ...this._vizAborts.keys()])) this._abortTaskSidecars(id);
      for (const parentId of this.crew.jobs.keys()) if (this.crew.record(parentId)?.status !== 'applying') this.crew.pause(parentId);
      const runs = [...this.runs.values()].map(entry => entry.promise);
      for (const id of this.runs.keys()) this.pause(id);
      const subagentIds = new Set([...this._subagentSessions.keys(), ...[...this._subagentSpawns.values()].map(spawn => spawn.taskId)]);
      const cleanup = [
        Promise.allSettled(runs),
        this.broker.browser.closeAllSessions(),
        this.broker.daemons.closeAll(),
        this.broker.mcpPool.closeAll(),
        this.dreams?.pauseAll?.(reason),
        ...(this.northStar?.listRuns?.() || []).filter(run => run.status === 'running').map(run => this.northStar.pauseRun(run.id, reason)),
        ...[...subagentIds].map(id => this._cleanupTaskSubagents(id)),
        ...[...new Set(this.providers.values())].map(provider => provider.closeAllSessions?.()),
      ];
      const results = await Promise.allSettled(cleanup);
      if (results.some(result => result.status === 'rejected')) throw fault('PRIVACY_CLEANUP_INCOMPLETE', 'Privacy settings were applied, but some previous work did not stop cleanly. Stop the affected session before continuing.');
    }
    return { ...this.getPrivacy(), permissions: this.getGlobalPermissions() };
  }
  clearOutboundAudit() {
    this.outboundAudit.clear();
    this._lastOutboundRequest = null;
    this._lastOutboundRequests?.clear?.();
    return this.getPrivacy();
  }
  async burnSession({ includeTasks = false } = {}) {
    this.store.snapshotWarnings?.clear();
    this._autoPermissionCache?.clear();
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const failures = [];
    const attempt = async (area, work) => {
      try { await work(); return true; }
      catch (cause) { failures.push({ area, code: String(cause?.code || 'CLEANUP_FAILED').slice(0, 80) }); return false; }
    };
    this.broker.projectConnections?.revoke();
    this._privacyController.abort();
    this._privacyController = new AbortController();
    this._burnEpoch += 1;
    if (includeTasks) this.store.db.exec('DELETE FROM workspace_turns; DELETE FROM workspace_imports;');
    this.memoryRecallStatus = { state: 'not_checked' };
    this._lastOutboundRequest = null;
    this._lastOutboundRequests?.clear?.();
    clearWidgetDataCache();
    await attempt('native app sessions', () => this.nativeSessions.clear());
    // Pause all background autonomous loops immediately
    await attempt('autopilot', () => this.autopilot?.pauseAll?.('Stopped by Burn Bag wipe'));
    await attempt('dream loops', () => this.dreams?.pauseAll?.('Stopped by Burn Bag wipe'));
    await attempt('scheduled goals', async () => {
      for (const run of this.northStar?.listRuns?.() || []) {
        if (run.status === 'running') await this.northStar.pauseRun(run.id, 'Stopped by Burn Bag wipe');
      }
    });
    for (const ctrl of [...this._bgSweepControllers]) {
      try { ctrl.abort(); } catch {}
    }
    this._bgSweepControllers.clear();
    for (const id of new Set([...this._sidecars.keys(), ...this._vizAborts.keys()])) {
      this._abortTaskSidecars(id);
    }
    for (const id of new Set([...this._subagentSessions.keys(), ...[...this._subagentSpawns.values()].map(spawn => spawn.taskId)])) {
      await attempt('subagents', () => this._cleanupTaskSubagents(id));
    }
    this.outboundAudit.clear();
    this.resetLearning();
    this.resetHyperTuner();
    this._vizTokens.clear();
    this.store.setLocalState('projectRunCommands', {});
    this.store.setLocalState('conclave_agent_xp', {});
    this.store.setLocalState('overwatchHistory', []);
    this.store.setLocalState('overwatchAlerts', []);
    this.store.setLocalState('advisorProposals', []);
    this.store.setLocalState('advisorLastAnalysis', null);
    this.store.setLocalState('advisorDismissed', []);
    await attempt('visualizers', () => fs.rm(join(this.store.dataDir, 'visualizers'), { recursive: true, force: true }));
    await attempt('overseer-twin.json', () => fs.rm(join(this.store.dataDir, 'overseer-twin.json'), { force: true }));
    await attempt('overseer memory', () => this.twin?.reset?.());
    this.deleteRefusalPattern(null);
    const browsersCleared = await attempt('browser sessions', () => this.broker.browser.closeAllSessions());
    await attempt('background processes', () => this.broker.daemons?.closeAll?.());
    this.broker.readImageObs?.clear?.();
    await Promise.all([...new Set(this.providers.values())].map(p => attempt('provider sessions', () => p?.closeAllSessions?.())));
    let tasksPurged = 0;
    let tasksSkipped = 0;
    if (includeTasks === true) {
      // Pause and drain active runs & crews first so Emergency Burn Bag wipes everything cleanly before VACUUM
      for (const id of [...this.runs.keys()]) {
        await attempt('active chats', () => this.pause(id));
      }
      if (this.runs.size > 0) {
        await Promise.race([
          Promise.allSettled([...this.runs.values()].map(e => e.promise)),
          new Promise(r => setTimeout(r, 2500).unref?.()),
        ]);
      }
      // Wipe persistent memories (including FTS5 shadow index & plaintext memory.md), scheduled jobs/runs,
      // benchmark artifacts, native runtime logs, and both disk + in-memory Dreams & NorthStar state on full Burn Bag wipe.
      await attempt('memory and schedules', () => this.store.transaction(() => {
        this.store.db.exec('DELETE FROM memories; DELETE FROM memory_edges; DELETE FROM memory_embeddings; DELETE FROM scheduled_runs; DELETE FROM scheduled_jobs;');
        if (this.store.hasMemoryFts) this.store.db.exec('DELETE FROM memories_fts');
        this.store.clearChatRecall();
        this.memory.updateControlPolicy({ pinnedIds: [], mutedIds: [] });
      }));
      await attempt('memory.md', () => fs.rm(join(this.store.dataDir, 'memory.md'), { force: true }));
      await attempt('dreams.json', () => fs.rm(join(this.store.dataDir, 'dreams.json'), { force: true }));
      await attempt('dreams', () => fs.rm(join(this.store.dataDir, 'dreams'), { recursive: true, force: true }));
      await attempt('dream-workspaces', () => fs.rm(join(this.store.dataDir, 'dream-workspaces'), { recursive: true, force: true }));
      await attempt('northstar', () => fs.rm(join(this.store.dataDir, 'northstar'), { recursive: true, force: true }));
      await attempt('latest-benchmark.json', () => fs.rm(join(this.store.dataDir, 'latest-benchmark.json'), { force: true }));
      await attempt('benchmarks', () => fs.rm(join(this.store.dataDir, 'benchmarks'), { recursive: true, force: true }));
      await attempt('native-runtime.log', () => fs.rm(join(this.store.dataDir, 'native-runtime.log'), { force: true }));
      await attempt('native-runtime.log.prev', () => fs.rm(join(this.store.dataDir, 'native-runtime.log.prev'), { force: true }));
      await attempt('dream state', () => this.dreams?.clearAll?.());
      await attempt('goal state', () => this.northStar?.clearAll?.());
      await attempt('autopilot state', () => this.autopilot?.clearAll?.());
      for (const task of this.store.listTaskSummaries()) {
        if (task.crewMember) continue;
        if (active.has(task.status) || this.runs.has(task.id) || this.crew.busy(task.id)) {
          tasksSkipped += 1;
          continue;
        }
        try {
          await this.purgeTask(task.id);
          tasksPurged += 1;
        } catch (cause) {
          failures.push({ area: 'saved chats', code: String(cause?.code || 'CLEANUP_FAILED').slice(0, 80) });
          tasksSkipped += 1;
        }
      }
      await attempt('files of a damaged chat', () => {
        const damaged = this.store.purgeDamagedTasks();
        tasksPurged += damaged;
        if (damaged) throw fault('FILES_MAY_REMAIN', 'A damaged chat was deleted, but the place of its files is not known.');
      });
      tasksSkipped = this.store.listTaskSummaries().length;
      if (tasksSkipped) failures.push({ area: 'saved chats', code: 'TASKS_REMAIN' });
      await attempt('database compaction', () => {
        if (!this.store.shredAndCompact()) throw fault('COMPACTION_INCOMPLETE', 'Database compaction did not complete.');
      });
      clearSnapshotFileCache();
    }
    clearWidgetDataCache();
    await attempt('local engine', () => this._onBurnSession?.({ includeTasks }));
    await attempt('MCP session credentials', () => this.broker.mcpRegistry.clearTransient());
    return {
      burned: failures.length === 0,
      partial: failures.length > 0,
      failures,
      cleared: { audit: true, learning: true, browsers: browsersCleared, tasksPurged, tasksSkipped },
      privacy: this.getPrivacy(),
      overseer: this.getOverseer(),
    };
  }
  getTransparencyConfig() {
    const stored = this.store.getLocalState('promptTransparency', DEFAULT_TRANSPARENCY_CONFIG);
    try { return normalizeTransparencyConfig({}, stored || DEFAULT_TRANSPARENCY_CONFIG); }
    catch { return normalizeTransparencyConfig({}, DEFAULT_TRANSPARENCY_CONFIG); }
  }
  getTransparency(taskId = null) {
    const config = this.getTransparencyConfig();
    let task = null;
    let activeTools = null;
    if (taskId) {
      try {
        task = this.getTask(taskId);
        activeTools = taskTools(task).map(({ name, description, parameters }) => ({ name, description, parameters }));
      } catch { task = null; }
    }
    return buildTransparencySnapshot(config, { task, activeTools });
  }
  updateTransparency(patch = {}, taskId = null) {
    const current = this.getTransparencyConfig();
    const next = normalizeTransparencyConfig(patch, current);
    this.store.setLocalState('promptTransparency', next);
    return this.getTransparency(taskId);
  }
  resetTransparency({ scope, promptId = null, toolName = null, taskId = null } = {}) {
    const current = this.getTransparencyConfig();
    let next = current;
    if (promptId) {
      next = normalizeTransparencyConfig({ prompts: { [promptId]: null } }, current);
    } else if (toolName) {
      next = normalizeTransparencyConfig({ tools: { [toolName]: null } }, current);
    } else if (scope === 'prompts') {
      next = { ...current, prompts: {} };
    } else if (scope === 'tools') {
      next = { ...current, tools: {} };
    } else if (scope === 'injections') {
      next = { ...current, injections: { ...DEFAULT_TRANSPARENCY_CONFIG.injections } };
    } else if (scope === 'all') {
      next = normalizeTransparencyConfig({}, DEFAULT_TRANSPARENCY_CONFIG);
    } else {
      throw Object.assign(fault('INVALID_TRANSPARENCY', 'Choose what to reset.'), { status: 400 });
    }
    this.store.setLocalState('promptTransparency', next);
    return this.getTransparency(taskId);
  }
  async purgeTask(id) {
    this._autoPermissionCache?.delete(id);
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(id);
    if (task.crewMember) throw fault('CREW_MEMBER', 'Purge crew workers through their parent conversation.');
    if (task.codeWorkspace) throw fault('WORKTREE_ATTACHED', 'Remove this chat’s GodCode worktree before deleting the chat.');
    this.crew.assertIdle(id);
    const childTasks = this.store.listTaskSummaries().filter(child => child.crewMember?.parentId === id);
    for (const child of childTasks) {
      if (active.has(child.status) || this.runs.has(child.id) || this.broker.locks.has(child.id)) {
        throw fault('TASK_ACTIVE', 'Wait for crew workers to finish settling before purging this chat.');
      }
    }
    if (this.sourceChanges.busy(id)) throw fault('SOURCE_BUSY', 'Source changes are still settling.');
    if (active.has(task.status) || this.runs.has(id) || this.broker.locks.has(id)) {
      throw fault('TASK_ACTIVE', 'Pause and settle the task before purging it.');
    }
    const ownedCrews = this.store.listCrewsForParent(id);
    let releaseLock;
    const lock = new Promise(resolve => { releaseLock = resolve; });
    this.broker.locks.set(id, lock);
    try {
      this._turnPreempted.delete(id);
      this._abortTaskSidecars(id);
      await this._cleanupTaskSubagents(id).catch(() => {});
      const pendingSidecars = [...(this._sidecars.get(id) || [])].map(e => e.promise).filter(Boolean);
      if (pendingSidecars.length) await Promise.allSettled(pendingSidecars);
      if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
      await this.nativeSessions.clear(id);
      await Promise.all([id, ...childTasks.map(child => child.id)].map(taskId => this.broker.mcpPool.closeTask(taskId)));
      const result = this.store.purgeTask(id);
      const purgeIds = [id, ...childTasks.map(c => c.id)];
      for (const pid of purgeIds) {
        this._streamSubs.delete(pid);
        this.timers?.clearTask(pid, 'Task purged');
        for (const key of [...this._workerSteers.keys()]) {
          if (key.startsWith(`${pid}:`)) this._workerSteers.delete(key);
        }
        await this.broker.browser.closeSession(pid, { resetPreferences: true }).catch(() => {});
        await this.broker.daemons?.stopAllForTask?.(pid).catch(() => {});
        this.broker.clearReadImages?.(pid);
        await Promise.all([...new Set(this.providers.values())].map(p => p?.dropTaskSession?.(pid).catch(() => {})));
        this._lastHyperTuner.delete(pid);
        this._vizTokens.delete(pid);
        try { this.autopilot?.forgetTask?.(pid); } catch {}
        await deleteTaskVisualizer(this.store.dataDir, pid).catch(() => {});
      }
      // Only delete workspaces created inside this runtime's managed workspaces or crews directories.
      let managedRoot = resolve(this.store.dataDir, 'workspaces') + sep;
      try { managedRoot = (await fs.realpath(resolve(this.store.dataDir, 'workspaces'))) + sep; } catch {}
      let crewsRoot = resolve(this.store.dataDir, 'crews') + sep;
      try { crewsRoot = (await fs.realpath(resolve(this.store.dataDir, 'crews'))) + sep; } catch {}
      let dreamWsRoot = resolve(this.store.dataDir, 'dream-workspaces') + sep;
      try { dreamWsRoot = (await fs.realpath(resolve(this.store.dataDir, 'dream-workspaces'))) + sep; } catch {}
      let ws = task.workspace ? resolve(task.workspace) : '';
      try { if (ws) ws = await fs.realpath(ws); } catch {}
      let workspaceDeleted = false, workspaceError = null;
      const isLiveUserDir = task.workspaceMode === 'live_ro' || task.workspaceMode === 'live_rw';
      if (!isLiveUserDir && ws && (ws.startsWith(managedRoot) || ws.startsWith(crewsRoot) || ws.startsWith(dreamWsRoot))) {
        try { await fs.rm(ws, { recursive: true, force: true }); workspaceDeleted = true; }
        catch { workspaceError = 'The chat was deleted, but its managed workspace could not be removed.'; }
      }
      for (const crew of ownedCrews) {
        if (!crew?.id || /[\\/]/.test(String(crew.id))) continue;
        let crewDir = resolve(this.store.dataDir, 'crews', String(crew.id));
        try { crewDir = await fs.realpath(crewDir); } catch {}
        if (crewDir.startsWith(crewsRoot)) {
          await fs.rm(crewDir, { recursive: true, force: true }).catch(() => {});
        }
      }
      return { ok: true, id, deleted: result.deleted, workspaceDeleted, workspaceError };
    } finally {
      if (this.broker.locks.get(id) === lock) this.broker.locks.delete(id);
      releaseLock();
    }
  }
  getGlobalPermissions() {
    const stored = this.store.getLocalState('permissionRules', [...DEFAULT_SAFE_PRESET]);
    return {
      rules: Array.isArray(stored) ? stored : [...DEFAULT_SAFE_PRESET],
      presets: PERMISSION_PRESETS,
      defaultSafePreset: DEFAULT_SAFE_PRESET
    };
  }
  updateGlobalPermissions(rules) {
    const validated = validatePermissionRules(rules);
    this.store.setLocalState('permissionRules', validated);
    this._autoPermissionCache?.clear();
    return {
      rules: validated,
      presets: PERMISSION_PRESETS,
      defaultSafePreset: DEFAULT_SAFE_PRESET
    };
  }
  updatePermissions(id, rules) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(id);
    if (task.status === 'cancelled') throw fault('TASK_TERMINAL', 'Cancelled tasks cannot change permissions.');
    const validated = rules === null ? null : validatePermissionRules(rules);
    this._autoPermissionCache?.delete(id);
    const updated = this.store.updateTask(id, current => {
      current.permissionRules = validated;
      return current;
    }, 'permissions.updated', { permissionRules: validated, source: 'owner' });
    return this._settleAccess(id) || updated;
  }
  /** Full access belongs to Overseer and YOLO. Leaving them, here or in the global rules, ends it
   * and closes the folders it opened. Narrowing needs no pause: the next call sees the new access. */
  _settleAccess(id) {
    const task = this.getTask(id);
    const opened = (task.extraDirectories || []).some(grant => grant?.automatic);
    if (!task.execution?.fullAccess && !opened) return null;
    if (task.execution?.fullAccess && accessStance(this._effectivePermissionRules(task)) !== 'ask') return null;
    this.broker.projectConnections?.revoke(id);
    this._autoPermissionCache?.delete(id);
    const { fullAccess, sshAgent, githubAccess, projectApi, ...execution } = task.execution;
    if (fullAccess) execution.network = false;
    return this._stopJobsIfNarrowed(task, this.store.updateTask(id, current => {
      current.execution = execution;
      current.extraDirectories = (current.extraDirectories || []).filter(grant => !grant?.automatic);
      return current;
    }, 'execution.updated', { execution, source: 'permissions', reason: 'Full access ended with its permission mode.' }));
  }
  async _screenFolder(task, call, probe, signal) {
    const overseer = this._resolveOverseer();
    if (!overseer) return { decision: 'ask', reason: 'No reviewer is connected.' };
    const outbound = this.outboundOptions();
    const requestedFolder = { path: probe.targetDir, access: probe.requestedAccess };
    this._emitStream(task.id, { type: 'permission.screening', callId: call.id, tool: call.name, target: probe.targetDir, overseerProviderId: overseer.provider.id });
    return judgePermissionRisk({
      provider: overseer.provider, backupProviders: overseer.backupProviders,
      toolName: call.name, args: call.args || {}, target: probe.targetDir, ...ownerRequest(task),
      priorOwnerApprovals: collectRecentOwnerApprovals(this.store.getRecentEvents(task.id, 200)),
      customInstructions: overseer.settings.customInstructions,
      sandboxContext: { ...permissionSandboxContext(task, call, outbound.privacy), requestedFolder },
      ...outbound, signal,
    });
  }
  /** Same grant the owner's "Allow" creates, marked so that leaving the mode closes it. */
  _openFolder(id, call, probe, screened) {
    const reason = screened?.reason || 'YOLO opens folders without asking';
    const task = this.store.updateTask(id, current => {
      const { replaces = [], ...grant } = probe.pendingGrant;
      const list = (current.extraDirectories || []).filter(item => !replaces.includes(item?.id));
      const index = list.findIndex(grant => grant?.id === probe.upgradeExistingId);
      if (index >= 0) list[index] = { ...list[index], access: probe.requestedAccess, automatic: true };
      else list.push({ ...grant, automatic: true });
      current.extraDirectories = list;
      return current;
    }, 'workspace.grant_added', { path: probe.targetDir, access: probe.requestedAccess, source: screened ? 'overseer' : 'yolo' });
    const receipt = { callId: call.id, tool: call.name, target: probe.targetDir, overseerProviderId: screened?.providerId || 'yolo', reason };
    this.store.appendEvent(id, 'permission.auto_approved', receipt);
    this._emitStream(id, { type: 'permission.auto_approved', ...receipt });
    return task;
  }
  _approvalScope(task, tool) {
    const browser = tool === 'browser.act' || tool === 'browser.eval'
      ? this.broker.browser?.sessions?.get(task.id) : null;
    return sha256(stableJson([task.id, task.contractVersion, task.providerId, task.workspace,
      task.workspaceMode, task.extraDirectories, task.planMode, task.execution, task.checks,
      this._effectivePermissionRules(task), this.getPrivacy().settings, this.getTransparencyConfig().tools,
      browser?.refNamespace, browser?.mainTargetId, browser?.lastUrl, browser?.snapshotSequence]));
  }
  _takeApprovedCall(task, snapshot) {
    const pending = task.approvedOnceCall;
    if (!pending) return null;
    // Consume before dispatch. The broker journals the original ID and owns
    // recovery after dispatch. Never transfer a grant to a new model request.
    this.store.updateTask(task.id, current => { current.approvedOnceCall = null; return current; });
    if (!pending.call) return null;
    if (pending.scope !== this._approvalScope(task, pending.call.name) || pending.snapshotHash !== snapshot.snapshotHash ||
        pending.epoch + 1 !== task.epoch || pending.argsHash !== sha256(stableJson(pending.call.args)) ||
        this.store.getOperation(task.id + ':' + pending.call.id)) {
      this._recordInterceptedToolError(task.id, pending.call, task.epoch, 'APPROVAL_STALE',
        'Workspace or permissions changed. Inspect the current state before trying again.');
      return null;
    }
    return pending;
  }
  resolveApproval(id, { decision, approvalId, argsHash, resume = true } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    this.crew.assertIdle(id);
    if (!['once', 'always', 'always_pattern', 'deny', 'allow_connection'].includes(decision)) {
      throw fault('INVALID_APPROVAL', 'Unsupported approval decision.');
    }
    if (typeof approvalId !== 'string' || !approvalId.trim() || typeof argsHash !== 'string' || !argsHash.trim()) {
      throw Object.assign(fault('APPROVAL_BINDING_REQUIRED', 'Approval decision must include approvalId and argsHash bound to the displayed request.'), { status: 400 });
    }
    const existing = this.getTask(id);
    const approval = existing.pendingApproval;
    if (approval) {
      if (existing.status === 'cancelled') {
        throw fault('TASK_TERMINAL', 'Cancelled tasks cannot resolve tool approvals.');
      }
      if (active.has(existing.status)) {
        throw fault('TASK_ACTIVE', 'Task is currently active.');
      }
      const expectedArgsHash = approval.argsHash || sha256(stableJson(approval.args || {}));
      if (approval.id !== approvalId || expectedArgsHash !== argsHash) {
        throw Object.assign(fault('APPROVAL_STALE', 'This approval submission is stale and does not match the currently pending tool request.'), { status: 409 });
      }
    } else if (existing.lastResolvedApproval
      && existing.lastResolvedApproval.id === approvalId
      && existing.lastResolvedApproval.argsHash === argsHash) {
      if (existing.lastResolvedApproval.decision === decision) {
        return { task: existing, resumed: false, duplicate: true };
      }
      throw Object.assign(fault('APPROVAL_STALE', 'This approval request was already resolved with a different decision.'), { status: 409 });
    } else {
      throw fault('NO_PENDING_APPROVAL', 'This task has no pending tool approval.');
    }
    if (decision !== 'deny' && approval.scope && (approval.scope !== this._approvalScope(existing, approval.tool)
        || argsHash !== sha256(stableJson(approval.args || {})))) {
      throw Object.assign(fault('APPROVAL_STALE', 'Access changed. Dismiss this request and try again.'), { status: 409 });
    }
    if (approval.tool === 'browser.act' && approval.args?.action === 'upload' && !['once', 'deny'].includes(decision))
      throw fault('INVALID_APPROVAL', 'File uploads require one-time approval.');
    if (approval.kind === 'helper_access' && !['once', 'deny'].includes(decision))
      throw fault('INVALID_APPROVAL', 'Helper access requires an explicit decision for this chat.');
    const connection = approval.kind === 'project_connection';
    if (decision !== 'deny' && connection !== (decision === 'allow_connection')) {
      throw fault('INVALID_APPROVAL', 'Project API access requires a separate chat approval.');
    }
    const grant = decision === 'allow_connection'
      ? this.broker.projectConnections?.prepareGrant(existing, approval, this.getPrivacy().settings) : null;
    if (decision === 'allow_connection' && !grant) throw fault('APPROVAL_STALE', 'Reconnect the provider and retry.');
    const now = new Date().toISOString();
    const updated = this.store.updateTask(id, current => {
      if (!current.pendingApproval) throw fault('NO_PENDING_APPROVAL', 'This task has no pending tool approval.');
      const curHash = current.pendingApproval.argsHash || sha256(stableJson(current.pendingApproval.args || {}));
      if (current.pendingApproval.id !== approvalId || curHash !== argsHash) {
        throw Object.assign(fault('APPROVAL_STALE', 'This approval submission is stale and does not match the currently pending tool request.'), { status: 409 });
      }
      const effectiveBefore = this._effectivePermissionRules(current);
      current.pendingApproval = null;
      // Remember exact refusals for this owner request, even across intervening approvals.
      const last = current.lastResolvedApproval;
      const declined = last?.contractVersion === current.contractVersion ? last?.declined || [] : [];
      current.lastResolvedApproval = {
        id: approvalId, argsHash: curHash, decision, resolvedAt: now, contractVersion: current.contractVersion,
        declined: decision === 'deny' ? [...declined.slice(-31), { tool: approval.tool, argsHash: curHash }] : declined,
      };
      if (current.blocker?.code === 'APPROVAL_REQUIRED') current.blocker = null;
      if (approval.kind === 'folder_grant' && decision !== 'deny' && approval.pendingGrant) {
        const { replaces = [], ...grant } = approval.pendingGrant;
        const list = (Array.isArray(current.extraDirectories) ? current.extraDirectories : []).filter(item => !replaces.includes(item?.id));
        const existingIdx = approval.upgradeExistingId
          ? list.findIndex(g => g && g.id === approval.upgradeExistingId)
          : list.findIndex(g => g && g.path === grant.path);
        if (existingIdx >= 0) {
          list[existingIdx] = { ...list[existingIdx], access: grant.access, grantedAt: now };
        } else {
          list.push({ ...grant, grantedAt: now });
        }
        current.extraDirectories = list;
        current.epoch += 1;
      } else if (approval.kind === 'helper_access') {
        current.helperAccess = decision === 'deny'
          ? { ...current.helperAccess, declined: current.contractVersion || 1 }
          : { allowed: [...new Set([...(current.helperAccess?.allowed || []), ...approval.harnesses])] };
        if (decision !== 'deny') current.epoch += 1;
      } else if (approval.kind === 'command_grant' && decision !== 'deny') {
        current.execution = { ...current.execution, enabled: true, network: false };
        current.epoch += 1;
      } else if (decision === 'always') {
        const nextRules = Array.isArray(current.permissionRules) ? [...current.permissionRules] : [...effectiveBefore];
        const allowRule = {
          tool: approval.tool,
          argsHash: sha256(stableJson(approval.args || {})),
          action: 'allow',
          reason: 'Approved exact arguments for this task'
        };
        current.permissionRules = insertTaskAllowRule(nextRules, allowRule);
      } else if (decision === 'always_pattern') {
        const derived = approval.suggestedPattern || derivePatternRule(approval.tool, approval.args || {});
        const nextRules = Array.isArray(current.permissionRules) ? [...current.permissionRules] : [...effectiveBefore];
        const allowRule = derived
          ? { tool: derived.tool, pattern: derived.pattern, action: 'allow', reason: `Approved "${derived.label}" for this task` }
          : { tool: approval.tool, argsHash: sha256(stableJson(approval.args || {})), action: 'allow', reason: 'Approved exact arguments for this task' };
        current.permissionRules = insertTaskAllowRule(nextRules, allowRule);
      }
      current.approvedOnceCall = decision !== 'deny' && approval.callId && approval.snapshotHash ? {
        call: { id: approval.callId, name: approval.tool, args: approval.args || {} },
        argsHash: curHash, snapshotHash: approval.snapshotHash, epoch: current.epoch,
        scope: this._approvalScope(current, approval.tool),
        ...(approval.reviewedTarget ? { reviewedTarget: approval.reviewedTarget } : {}),
        // Folder and provider access never imply consent to the operation.
        once: approval.kind === 'command_grant' || (!approval.kind && decision === 'once'),
      } : null;
      return current;
    }, 'permission.resolved', {
      approvalId: approval.id,
      callId: approval.callId,
      tool: approval.tool,
      target: approval.target || '',
      decision,
      source: 'owner',
      ...(decision === 'deny' ? { guidance: deniedNote(approval) } : {})
    });
    grant?.();
    if (decision === 'deny') {
      this._recordInterceptedToolError(
        id,
        { id: approval.callId || approval.id, name: approval.tool, args: approval.args || {} },
        updated.epoch,
        'PERMISSION_DENIED',
        deniedNote(approval)
      );
    }
    for (const trailing of Array.isArray(approval.trailingCalls) ? approval.trailingCalls : []) {
      this._recordInterceptedToolError(id, { id: trailing.id, name: trailing.name, args: {} },
        updated.epoch, 'SKIPPED_AFTER_ABORT', 'Batch paused for approval. Reassess this remaining step.');
    }
    this._emitStream(id, { type: 'permission.resolved', approvalId: approval.id, tool: approval.tool, decision });
    let resumed = false;
    let finalTask = this.getTask(id);
    if (resume !== false) {
      if (!this.runs.has(id)) {
        finalTask = this.resume(id);
        resumed = true;
        this.run(id).catch(() => {});
      } else {
        // Handle synchronous subscribeStream race where _run() emitted permission.requested right before run().finally() deletes this.runs.
        const activeRun = this.runs.get(id);
        resumed = true;
        activeRun?.promise?.finally(() => {
          if (this.closed || this.runs.has(id)) return;
          try {
            const cur = this.getTask(id);
            if (cur.status === 'paused' && !cur.pendingApproval) {
              this.resume(id);
              this.run(id).catch(() => {});
            }
          } catch {}
        });
      }
    }
    return { task: finalTask, resumed };
  }
  async explainPendingApproval(id, { approvalId, signal } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    const task = this.getTask(id);
    const approval = task.pendingApproval;
    if (!approvalId || approval?.id !== approvalId) {
      throw Object.assign(fault('APPROVAL_STALE', 'This approval request is no longer pending.'), { status: 409 });
    }
    const overseer = this._resolveOverseer();
    if (!overseer) {
      throw fault('OVERSEER_UNAVAILABLE', 'Enable an Overseer model in Settings → Agent behavior to explain approvals.');
    }
    const { policySignal, ...outbound } = this.outboundOptions();
    const result = await explainPendingApproval({
      provider: overseer.provider,
      backupProviders: overseer.backupProviders || [],
      approval,
      objective: ownerRequest(task).objective,
      customInstructions: overseer.settings?.customInstructions || '',
      ...outbound,
      signal: signal ? AbortSignal.any([policySignal, signal]) : policySignal,
    });
    if (policySignal.aborted || this.getTask(id).pendingApproval?.id !== approvalId) {
      throw Object.assign(fault('APPROVAL_STALE', 'Privacy or approval changed. Review the current request.'), { status: 409 });
    }
    return { ...result, approvalId };
  }
  resolveUnknownOperations(id, { operationId, operationIds, resolution = 'failed', note = 'Resolved by owner after interruption.', resume = false, source = 'owner', overseerProviderId = null } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    this.crew.assertIdle(id);
    if (!['failed', 'succeeded'].includes(resolution)) {
      throw fault('INVALID_RESOLUTION', 'Resolution must be "failed" or "succeeded".');
    }
    const task = this.getTask(id);
    if (active.has(task.status) || this.runs.has(id) || this.broker.locks.has(id)) {
      throw fault('TASK_ACTIVE', 'Pause and wait for active work to settle before reconciling operations.');
    }
    const pending = this.getOperations(id).filter(op => !['succeeded', 'failed'].includes(op.status));
    // Resolve exactly the set shown at confirmation. A changed set needs a fresh review.
    if (operationIds !== undefined) {
      const reviewed = new Set(Array.isArray(operationIds) ? operationIds : []);
      if (operationId !== undefined || !reviewed.size || reviewed.size !== operationIds.length ||
          reviewed.size !== pending.length || pending.some(op => !reviewed.has(op.id))) {
        throw fault('REVIEW_STALE', 'Interrupted steps changed. Review the latest list.');
      }
    } else if (operationId === undefined && pending.length > 1) {
      throw fault('REVIEW_STALE', 'Select the interrupted steps to review.');
    }
    const unresolved = operationId === undefined ? pending : pending.filter(op => op.id === operationId);
    if (!unresolved.length || task.pendingApproval || task.pendingQuestion) {
      throw fault('REVIEW_STALE', 'The pending decision changed. Review the latest activity.');
    }
    const resolvedAt = new Date().toISOString();
    for (const op of unresolved) {
      const settled = source === 'overseer' ? settledByOverseer(op, resolution) : null;
      this.store.putOperation({
        ...op,
        status: resolution,
        result: {
          ...(settled || (op.result && typeof op.result === 'object' ? op.result : {})),
          ok: resolution === 'succeeded',
          reconciledByOwner: source === 'owner',
          ...(source === 'overseer' ? { reconciledByOverseer: true, overseerProviderId } : {}),
          note: String(note || 'Resolved by owner').slice(0, 400),
          resolvedAt,
        },
        updatedAt: resolvedAt,
      }, ...(settled ? ['tool.reconciled', { operationId: op.id, status: resolution, result: settled }] : []));
    }
    // Also auto-settle any remaining interrupted harmless / never-dispatched ops.
    const autoSettled = this._settleHarmlessOperations(id, { updateTask: false });
    const remaining = this.getOperations(id).filter(op => !['succeeded', 'failed'].includes(op.status)).length;
    const updated = this.store.updateTask(id, current => {
      if (remaining) return { ...current, status: 'blocked', blocker: { code: 'OUTCOME_UNKNOWN', message: 'Review the remaining interrupted steps.' } };
      const next = { ...current };
      if (['OUTCOME_UNKNOWN', 'RESTART_RECONCILIATION'].includes(next.blocker?.code)) next.blocker = null;
      if (resume && !terminal.has(next.status)) {
        const ensured = this._ensureLiveProviderTask(next);
        return { ...ensured, status: 'queued', blocker: null, pendingApproval: null };
      }
      if (next.status === 'blocked' && !next.blocker) next.status = 'paused';
      return next;
    }, 'operations.reconciled', { count: unresolved.length + autoSettled, operationId, resolution, source, ...(overseerProviderId ? { overseerProviderId } : {}) });
    const resumed = Boolean(resume && updated.status === 'queued');
    if (resumed) this.run(id).catch(() => {});
    return { task: updated, resolvedCount: unresolved.length + autoSettled, resumed };
  }
  async reconcileOperationWithOverseer(id, { operationId, resume = true, signal } = {}) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    this.crew.assertIdle(id);
    const task = this.getTask(id);
    if (active.has(task.status) || this.runs.has(id) || this.broker.locks.has(id)) {
      throw fault('TASK_ACTIVE', 'Pause and wait for active work to settle before reconciling operations.');
    }
    if (operationId === undefined) await this._reconcileIdleOperations(id);
    const pending = this.getOperations(id).filter(op => !['succeeded', 'failed'].includes(op.status));
    const targetOp = operationId === undefined ? pending[0] : pending.find(op => op.id === operationId);
    if (!targetOp || task.pendingApproval || task.pendingQuestion) {
      throw fault('REVIEW_STALE', 'The pending decision changed. Review the latest activity.');
    }
    if (MEMORY_MUTATIONS.has(targetOp.name)) throw fault('OWNER_REVIEW_REQUIRED', 'Check saved memories before resolving this step.');
    const overseer = this._resolveOverseer();
    if (!overseer) {
      throw fault('OVERSEER_UNAVAILABLE', 'Enable an Overseer model in Settings → Agent behavior to let Overseer handle interrupted steps.');
    }
    const { privacy, onOutbound, extraSecrets } = this.outboundOptions();
    const verdict = await judgeInterruptedOperation({
      provider: overseer.provider,
      backupProviders: overseer.backupProviders || [],
      operation: targetOp,
      objective: ownerRequest(task).objective,
      customInstructions: overseer.settings?.customInstructions || '',
      privacy,
      onOutbound,
      extraSecrets,
      signal,
    });
    if (!verdict.ok || verdict.resolution === 'uncertain') {
      return {
        ok: false,
        task: this.getTask(id),
        resolvedCount: 0,
        resumed: false,
        resolution: 'uncertain',
        reason: verdict.reason,
        providerId: verdict.providerId || overseer.provider?.id || null,
      };
    }
    const resolved = this.resolveUnknownOperations(id, {
      operationId: targetOp.id,
      resolution: verdict.resolution,
      note: `Overseer (${verdict.providerId || overseer.provider?.id || 'overseer'}): ${verdict.reason}`,
      resume,
      source: 'overseer',
      overseerProviderId: verdict.providerId || overseer.provider?.id || null,
    });
    return {
      ok: true,
      ...resolved,
      resolution: verdict.resolution,
      reason: verdict.reason,
      providerId: verdict.providerId || overseer.provider?.id || null,
    };
  }
  async _autoReconcileUnknownOperations(id, epoch, unknownOps = [], signal) {
    if (this.closed || !this._current(id, epoch, signal)) return unknownOps;
    const list = Array.isArray(unknownOps) ? unknownOps.filter(op => op && !['succeeded', 'failed'].includes(op.status)) : [];
    if (!list.length) return [];
    const task = this.getTask(id);
    if (!task || task.pendingApproval || task.pendingQuestion) return list;
    const isStrictPreset = ['default', 'strict', 'review'].includes(task.permissionPreset)
      || ['default', 'strict', 'review'].includes(task.permissions?.preset)
      || (Array.isArray(task.permissionRules) && task.permissionRules.some(r => r?.tool === 'repo.write' && r?.action === 'ask' && !r?.pattern));
    if (isStrictPreset) return list;
    const overseer = this._resolveOverseer();
    if (!overseer) return list;
    const { privacy, onOutbound, extraSecrets } = this.outboundOptions();
    const maxOps = Math.min(list.length, 4);
    for (let i = 0; i < maxOps; i++) {
      if (this.closed || !this._current(id, epoch, signal)) break;
      const op = list[i];
      if (MEMORY_MUTATIONS.has(op.name)) continue;
      // A crash leaves no recorded result, so a finished deploy looks the same as one that never ran.
      // Only the owner can settle that. The broker already settled read-only steps and files it could compare.
      const result = op.executionResult;
      if (!result || !(Number.isInteger(result.exitCode) || result.signal || result.timedOut || result.cancelled || result.detachedObserved || result.drainUncertain)) continue;
      let verdict;
      try {
        verdict = await judgeInterruptedOperation({
          provider: overseer.provider,
          backupProviders: overseer.backupProviders || [],
          operation: op,
          objective: ownerRequest(task).objective,
          customInstructions: overseer.settings?.customInstructions || '',
          privacy,
          onOutbound,
          extraSecrets,
          signal,
        });
      } catch {
        continue;
      }
      if (this.closed || !this._current(id, epoch, signal)) break;
      if (!verdict?.ok || !['failed', 'succeeded'].includes(verdict.resolution)) continue;
      const resolvedAt = new Date().toISOString();
      const overseerProviderId = verdict.providerId || overseer.provider?.id || null;
      const note = `Overseer auto-reconciled (${overseerProviderId || 'overseer'}): ${verdict.reason}`;
      const settled = settledByOverseer(op, verdict.resolution);
      this.store.putOperation({
        ...op,
        status: verdict.resolution,
        result: {
          ...settled,
          reconciledByOwner: false,
          reconciledByOverseer: true,
          autoReconciled: true,
          overseerProviderId,
          note: String(note).slice(0, 400),
          resolvedAt,
        },
        updatedAt: resolvedAt,
      }, 'tool.reconciled', { operationId: op.id, status: verdict.resolution, result: settled });
      const payload = {
        count: 1,
        operationId: op.id,
        name: op.name,
        command: typeof op.args?.command === 'string' ? redactOutboundText(op.args.command, extraSecrets).text.slice(0, 200) : null,
        resolution: verdict.resolution,
        source: 'overseer',
        auto: true,
        overseerProviderId,
        reason: redactOutboundText(verdict.reason, extraSecrets).text,
      };
      this.store.appendEvent(id, 'operations.reconciled', payload);
      this._emitStream(id, { type: 'operations.reconciled', ...payload });
    }
    return this.getOperations(id).filter(op => !['succeeded', 'failed'].includes(op.status));
  }
  renameTask(id, title) {
    if (this.closed) throw fault('RUNTIME_CLOSED', 'Runtime is closed.');
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 200 || /[\0\r\n]/.test(title)) {
      throw fault('INVALID_TITLE', 'Title must be a single-line string of 1–200 characters.');
    }
    const clean = title.trim();
    const existing = this.getTask(id);
    if (existing.title === clean && existing.titleSource === 'owner') return existing;
    return this.store.updateTask(id, current => {
      current.title = clean;
      current.titleSource = 'owner';
      return current;
    }, 'task.renamed', { from: existing.title || '', to: clean, source: 'owner' });
  }
}
