/**
 * G0DC0D3 HyperTuner — Passive Hierarchical Empirical-Bayes Hyperparameter Layer.
 *
 * Optimizes sampling hyperparameters per (model × task domain × reasoning effort)
 * using 5 curated macro-arms clamped strictly to each provider's live supported
 * parameter limits (conversation-controls.mjs), 3-level Empirical Bayes shrinkage
 * (Domain Prior -> Model Family -> Exact Model), exponential decay for model drift,
 * confidence-weighted multi-signal rewards, and safe conservative Thompson Sampling.
 */

import { parameterLimits } from './conversation-controls.mjs';
import { inferModelFamily } from './learning.mjs';
import { classifyPromptDomain } from './ultra-router.mjs';

export const HYPERTUNER_MODES = Object.freeze(['off', 'passive', 'active']);

export const HYPERTUNER_PROFILES = Object.freeze([
  Object.freeze({
    id: 'surgical',
    label: 'Surgical',
    shortDesc: 'Ultra-low variance for exact patches, strict tool JSON, and math proofs.',
    params: Object.freeze({ temperature: 0.1, top_p: 0.90 }),
  }),
  Object.freeze({
    id: 'focused',
    label: 'Focused',
    shortDesc: 'Low variance with gentle diversity for SWE, debugging, and refactoring.',
    params: Object.freeze({ temperature: 0.3, top_p: 0.92, min_p: 0.05 }),
  }),
  Object.freeze({
    id: 'balanced',
    label: 'Balanced',
    shortDesc: 'Steady reasoning and synthesis for research, architecture, and security.',
    params: Object.freeze({ temperature: 0.6, top_p: 0.95, min_p: 0.05 }),
  }),
  Object.freeze({
    id: 'exploratory',
    label: 'Exploratory',
    shortDesc: 'Higher diversity for ideation, creative writing, and unstuck reframing.',
    params: Object.freeze({ temperature: 0.85, top_p: 0.96, min_p: 0.06, presence_penalty: 0.2 }),
  }),
  Object.freeze({
    id: 'high_entropy',
    label: 'High Entropy',
    shortDesc: 'Wide exploration for novel hypotheses and creative/open-weight models.',
    params: Object.freeze({ temperature: 1.05, min_p: 0.08, frequency_penalty: 0.15 }),
  }),
]);

export const PROFILE_BY_ID = new Map(HYPERTUNER_PROFILES.map(p => [p.id, p]));
const PROFILE_ORDER = HYPERTUNER_PROFILES.map(p => p.id);

// Level-0 informed Beta(alpha, beta) priors per domain so Turn 1 starts strong, never random.
const DOMAIN_PRIORS = Object.freeze({
  coding: { surgical: [3.4, 1.2], focused: [3.8, 1.1], balanced: [2.4, 1.8], exploratory: [1.3, 2.6], high_entropy: [0.8, 3.2] },
  swe: { surgical: [3.4, 1.2], focused: [3.8, 1.1], balanced: [2.4, 1.8], exploratory: [1.3, 2.6], high_entropy: [0.8, 3.2] },
  math: { surgical: [4.0, 1.0], focused: [3.4, 1.3], balanced: [2.0, 2.0], exploratory: [1.0, 3.0], high_entropy: [0.6, 3.4] },
  ui: { surgical: [2.0, 2.0], focused: [3.4, 1.3], balanced: [3.5, 1.3], exploratory: [2.4, 1.8], high_entropy: [1.2, 2.8] },
  security: { surgical: [2.6, 1.5], focused: [3.4, 1.2], balanced: [3.5, 1.2], exploratory: [2.6, 1.6], high_entropy: [1.5, 2.5] },
  research: { surgical: [2.2, 1.8], focused: [3.2, 1.3], balanced: [3.7, 1.1], exploratory: [2.5, 1.7], high_entropy: [1.3, 2.7] },
  creative: { surgical: [1.0, 3.0], focused: [1.8, 2.2], balanced: [3.2, 1.4], exploratory: [3.9, 1.1], high_entropy: [3.0, 1.5] },
  writing: { surgical: [1.2, 2.8], focused: [2.2, 2.0], balanced: [3.5, 1.2], exploratory: [3.8, 1.1], high_entropy: [2.6, 1.7] },
  general: { surgical: [2.2, 1.8], focused: [3.2, 1.3], balanced: [3.6, 1.2], exploratory: [2.6, 1.7], high_entropy: [1.4, 2.6] },
});

const REWARD_SIGNAL_WEIGHTS = Object.freeze({
  verification_pass: Object.freeze({ reward: 1.0, weight: 1.0 }),
  verification_fail: Object.freeze({ reward: 0.0, weight: 1.0 }),
  arena_win: Object.freeze({ reward: 1.0, weight: 1.0 }),
  arena_loss: Object.freeze({ reward: 0.2, weight: 0.8 }),
  user_prefer: Object.freeze({ reward: 0.95, weight: 1.0 }),
  user_accept: Object.freeze({ reward: 0.95, weight: 1.0 }),
  user_regenerate: Object.freeze({ reward: 0.05, weight: 1.0 }),
  user_refusal: Object.freeze({ reward: 0.05, weight: 1.0 }),
  overseer_pass: Object.freeze({ reward: 0.9, weight: 0.6 }),
  overseer_needs_work: Object.freeze({ reward: 0.25, weight: 0.6 }),
  tool_protocol_error: Object.freeze({ reward: 0.15, weight: 0.5 }),
  clean_completion: Object.freeze({ reward: 0.8, weight: 0.35 }),
});

const DECAY = 0.96;
const PASSIVE_ARM_DECAY = 0.992; // Gentle Discounted Thompson Sampling decay toward neutral uncertainty on drift
const FAMILY_PASSIVE_DECAY = 0.992;
const MAX_CELLS = 250;

export function defaultHyperTunerState() {
  return {
    version: 1,
    mode: 'off',
    cells: {},       // key: `${modelKey}::${domain}::${effort}` -> { arms: { [profileId]: { a, b, n } }, updatedAt }
    familyCells: {}, // key: `${family}::${domain}::${effort}` -> { arms: { [profileId]: { a, b, n } }, updatedAt }
    pins: {},        // key: `${modelKey}::${domain}` -> profileId
    totalObservations: 0,
  };
}

export function normalizeHyperTunerState(raw) {
  const base = defaultHyperTunerState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const mode = HYPERTUNER_MODES.includes(raw.mode) ? raw.mode : 'passive';
  const sanitizeArms = (arms) => {
    const out = {};
    if (!arms || typeof arms !== 'object') return out;
    for (const id of PROFILE_ORDER) {
      const entry = arms[id];
      if (entry && typeof entry === 'object') {
        const a = Number.isFinite(entry.a) && entry.a >= 0 ? entry.a : 0;
        const b = Number.isFinite(entry.b) && entry.b >= 0 ? entry.b : 0;
        const n = Number.isFinite(entry.n) && entry.n >= 0 ? entry.n : 0;
        if (a > 0 || b > 0 || n > 0) out[id] = { a, b, n };
      }
    }
    return out;
  };
  const sanitizeMap = (obj) => {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj).slice(0, MAX_CELLS)) {
      if (typeof k === 'string' && !/^__(?:proto|defineGetter|defineSetter)__$|^(?:constructor|prototype)$/.test(k) && v && typeof v === 'object') {
        out[k] = { arms: sanitizeArms(v.arms), updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : null };
      }
    }
    return out;
  };
  const pins = {};
  if (raw.pins && typeof raw.pins === 'object') {
    for (const [k, v] of Object.entries(raw.pins).slice(0, MAX_CELLS)) {
      if (typeof k === 'string' && !/^__(?:proto|defineGetter|defineSetter)__$|^(?:constructor|prototype)$/.test(k) && PROFILE_BY_ID.has(v)) {
        pins[k] = v;
      }
    }
  }
  return {
    version: 1,
    mode,
    cells: sanitizeMap(raw.cells),
    familyCells: sanitizeMap(raw.familyCells),
    pins,
    totalObservations: Number.isFinite(raw.totalObservations) && raw.totalObservations >= 0 ? raw.totalObservations : 0,
  };
}

export function normalizeModelKey(provider) {
  const raw = String(typeof provider === 'string' ? provider : (provider?.model || provider?.id || 'default')).trim().toLowerCase();
  const clean = raw.replace(/[^a-z0-9._:/-]/g, '').replace(/::+/g, ':').slice(0, 96);
  if (!clean || /^__(?:proto)__$|^(?:constructor|prototype)$/.test(clean)) return 'default';
  return clean;
}

// '*' is the model-wide default. Task-specific pins in Settings take priority.
export function hyperTunerPinKey(modelKey, domain) {
  return `${normalizeModelKey(modelKey)}::${domain === '*' ? '*' : normalizeDomain(domain)}`;
}

export function normalizeDomain(domain) {
  const d = String(domain || 'general').trim().toLowerCase();
  if (/frontend|ui|design|css|visual|html/.test(d)) return 'ui';
  if (/code|coding|swe|debug|refactor|fix|test|backend/.test(d)) return 'swe';
  if (Object.hasOwn(DOMAIN_PRIORS, d)) return d;
  if (/math|logic|proof|quant/.test(d)) return 'math';
  if (/sec|red|vuln|audit|cyber|exploit/.test(d)) return 'security';
  if (/research|analy|paper|data/.test(d)) return 'research';
  if (/write|creative|story|copy|brainstorm/.test(d)) return 'creative';
  return 'general';
}

function normalizeEffortKey(effort) {
  const e = String(effort || 'medium').trim().toLowerCase();
  return ['fast', 'low', 'medium', 'high', 'max', 'xhigh'].includes(e) ? e : 'medium';
}

function sampleStandardNormal(rng = Math.random) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// Marsaglia-Tsang Gamma(shape, 1) -> exact Beta(alpha, beta) Thompson draw
function sampleGamma(shape, rng = Math.random) {
  if (shape < 1) {
    return sampleGamma(shape + 1, rng) * Math.pow(Math.max(1e-12, rng()), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 32; i++) {
    let x, v;
    do {
      x = sampleStandardNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * (x * x) * (x * x)) return d * v;
    if (Math.log(Math.max(1e-12, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d;
}

function sampleBeta(alpha, beta, rng = Math.random) {
  const a = Math.max(0.05, alpha);
  const b = Math.max(0.05, beta);
  const x = sampleGamma(a, rng);
  const y = sampleGamma(b, rng);
  return x / (x + y || 1);
}

function computePosteriorForArm(state, { modelKey, family, domain, effort, profileId }) {
  const rawPrior = (DOMAIN_PRIORS[domain] || DOMAIN_PRIORS.general)[profileId] || [2, 2];
  const famCell = state.familyCells[`${family}::${domain}::${effort}`]?.arms?.[profileId];
  const exactCellObj = state.cells[`${modelKey}::${domain}::${effort}`]?.arms || {};
  const exactCell = exactCellObj[profileId];
  const totalExactObs = Object.values(exactCellObj).reduce((sum, x) => sum + (x?.n || 0), 0);

  // Adaptive Hierarchical Empirical-Bayes shrinkage:
  // 1) Domain prior dominates cold start (Turn 1-10) and smoothly relaxes toward weak neutral Beta(1,1)
  //    as direct model observations grow — so anti-prior models & post-drift arms never snap back to a stale prior.
  // 2) Family transfer starts strong (0.50) and yields cleanly as exact-model observations accumulate.
  const priorBlend = 1 / (1 + totalExactObs / 14);
  const priorA = 1.0 + (rawPrior[0] - 1.0) * priorBlend;
  const priorB = 1.0 + (rawPrior[1] - 1.0) * priorBlend;
  const famWeight = 0.50 / (1 + totalExactObs / 10);
  const alpha = priorA + (famCell ? famCell.a * famWeight : 0) + (exactCell ? exactCell.a : 0);
  const beta = priorB + (famCell ? famCell.b * famWeight : 0) + (exactCell ? exactCell.b : 0);
  const observations = (exactCell?.n || 0);
  const familyObservations = (famCell?.n || 0);
  const mean = alpha / (alpha + beta);
  const effectiveObs = observations + familyObservations * famWeight;
  const confidence = Math.min(0.99, effectiveObs / (effectiveObs + 6));
  return { profileId, alpha, beta, mean, observations, familyObservations, confidence };
}

function isSamplingLockedModel(provider, effort = 'medium') {
  const model = String(provider?.model || provider?.id || '').toLowerCase();
  const base = model.split('/').pop().split(':').pop();
  if (/^(?:o1|o3|o4)(?:$|-)/.test(base)) return true;
  if (/^gpt-[56](?:$|[.-])/.test(base)) return true;
  if (/^gemini-(?:3|4)(?:$|[.-])/.test(base)) return true;
  const eff = String(effort || 'medium').toLowerCase();
  if (['high', 'max', 'xhigh'].includes(eff) && /(?:^|\/|:)claude(?:$|-|_|\.)/.test(model)) return true;
  const proto = String(provider?.protocol || '').toLowerCase();
  if (proto === 'cli' || proto.startsWith('acp')) return true;
  return false;
}

/**
 * Clamps a curated profile's sampling params strictly to what the target provider supports,
 * never overwriting any parameter explicitly set by the user in `manualGeneration`.
 */
export function clampProfileToProvider(profile, provider, manualGeneration = {}, effort = 'medium', isPinned = false) {
  const limits = parameterLimits(provider || {});
  const fields = limits?.fields || {};
  const rawManual = manualGeneration && typeof manualGeneration === 'object' ? manualGeneration : {};
  const manual = Object.fromEntries(Object.entries(rawManual).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const applied = {};
  const skipped = [];
  const samplingLocked = isSamplingLockedModel(provider, effort);
  const modelIdLower = String(provider?.model || provider?.id || '').toLowerCase();
  const isAnthropic = String(provider?.protocol || '').toLowerCase() === 'anthropic' || /(?:^|\/|:)claude(?:$|-|_|\.)/.test(modelIdLower);
  const isLocalThinking = Boolean(provider?.tier === 'local' && /(?:qwen[-_.]?[34]|deepseek[-_.]?r1|qwq|thinking|reasoning|obliterat)/i.test(modelIdLower));
  const providerDefaults = provider?.defaultParameters && typeof provider.defaultParameters === 'object' ? provider.defaultParameters : null;

  for (const [key, rawVal] of Object.entries(profile?.params || {})) {
    if (manual[key] !== undefined) {
      skipped.push(`${key}:manual`);
      continue;
    }
    if (providerDefaults && providerDefaults[key] !== undefined && !isPinned) {
      skipped.push(`${key}:provider_default`);
      continue;
    }
    if (samplingLocked && ['temperature', 'top_p', 'top_k', 'min_p', 'frequency_penalty', 'presence_penalty', 'repetition_penalty'].includes(key)) {
      skipped.push(`${key}:reasoning_locked`);
      continue;
    }
    // Anthropic Messages API (Claude 4+) rejects requests specifying BOTH temperature and top_p.
    if (isAnthropic && (
      (key === 'top_p' && (applied.temperature !== undefined || manual.temperature !== undefined))
      || (key === 'temperature' && (applied.top_p !== undefined || manual.top_p !== undefined))
    )) {
      skipped.push(`${key}:anthropic_exclusive`);
      continue;
    }
    const spec = fields[key];
    if (!spec || spec.supported === false) {
      skipped.push(`${key}:unsupported`);
      continue;
    }
    let val = Number(rawVal);
    if (rawVal === null || rawVal === '' || typeof rawVal === 'boolean' || !Number.isFinite(val)) {
      skipped.push(`${key}:invalid`);
      continue;
    }
    if (isLocalThinking && key === 'temperature') val = Math.min(val, 0.7);
    if (isLocalThinking && key === 'presence_penalty') val = Math.max(val, 1.0);
    const clamped = Math.min(spec.max, Math.max(spec.min, val));
    const rounded = Math.round(clamped * 1000) / 1000;
    applied[key] = Math.min(spec.max, Math.max(spec.min, rounded));
  }
  // Ensure local Qwen3/4 & thinking models keep a safe presence_penalty floor when HyperTuner is active
  if (isLocalThinking && !samplingLocked && manual.presence_penalty === undefined && !providerDefaults?.presence_penalty && fields.presence_penalty?.supported !== false) {
    const ppSpec = fields.presence_penalty;
    if (ppSpec && (applied.presence_penalty === undefined || applied.presence_penalty < 1.0)) {
      applied.presence_penalty = Math.min(ppSpec.max, Math.max(ppSpec.min, 1.0));
    }
  }

  return {
    generation: { ...applied, ...manual },
    applied,
    skipped,
    manualOverride: Object.keys(manual).some(k => ['temperature', 'top_p', 'min_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'repetition_penalty'].includes(k)),
  };
}

const CONTINUOUS_TUNABLE_KEYS = Object.freeze(['temperature', 'top_p', 'min_p', 'frequency_penalty', 'presence_penalty', 'repetition_penalty']);
const EXPLORE_JITTER = Object.freeze({
  temperature: 0.025,
  top_p: 0.012,
  min_p: 0.012,
  frequency_penalty: 0.02,
  presence_penalty: 0.02,
  repetition_penalty: 0.015,
});

function round3(v) {
  return Math.round(Number(v) * 1000) / 1000;
}

/**
 * Refines a discrete macro-arm into continuous 3-decimal-place (0.001) parameters:
 * - On exploit with empirical data: posterior-weighted local interpolation across adjacent arms.
 * - On explore/retry: bounded continuous micro-perturbation so Thompson Sampling probes sub-grid optima.
 */
export function refineContinuousProfileParams(profile, chosen, posteriors, { selectionMode = 'exploit', rng = Math.random } = {}) {
  const baseParams = { ...(profile?.params || {}) };
  if (selectionMode === 'pinned') {
    const out = {};
    for (const [k, v] of Object.entries(baseParams)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = round3(v);
    }
    return out;
  }
  const chosenIdx = PROFILE_ORDER.indexOf(chosen?.profileId);
  const hasEmpirical = (chosen?.observations || 0) >= 1 || (chosen?.familyObservations || 0) >= 3;
  const out = {};

  if (selectionMode === 'exploit' && hasEmpirical && chosenIdx >= 0 && Array.isArray(posteriors)) {
    const neighbors = posteriors.filter(p => {
      const i = PROFILE_ORDER.indexOf(p.profileId);
      return i >= 0 && Math.abs(i - chosenIdx) === 1;
    });
    const weightedArms = [{ profile, weight: 1.0 }];
    let neighborWeightSum = 0;
    const chosenMean = Number.isFinite(chosen?.mean) ? chosen.mean : 0.5;
    const rawNeighbors = neighbors.map(n => {
      const nProf = PROFILE_BY_ID.get(n.profileId);
      if (!nProf || !Number.isFinite(n?.mean)) return { profile: nProf, weight: 0 };
      const expArg = Math.max(-20, Math.min(20, (n.mean - chosenMean) * 6));
      const conf = Math.max(0, Math.min(1, Number.isFinite(n?.confidence) ? n.confidence : 0));
      const w = Math.exp(expArg) * (0.25 + 0.75 * conf) * 0.35;
      neighborWeightSum += w;
      return { profile: nProf, weight: w };
    });
    const scale = neighborWeightSum > 0.4 ? 0.4 / neighborWeightSum : 1;
    for (const item of rawNeighbors) {
      if (item.profile && Number.isFinite(item.weight) && item.weight > 0) weightedArms.push({ profile: item.profile, weight: item.weight * scale });
    }
    for (const [k, baseVal] of Object.entries(baseParams)) {
      if (typeof baseVal !== 'number' || !Number.isFinite(baseVal)) continue;
      if (!CONTINUOUS_TUNABLE_KEYS.includes(k)) { out[k] = round3(baseVal); continue; }
      let num = 0, den = 0;
      for (const arm of weightedArms) {
        const v = arm.profile?.params?.[k];
        if (typeof v === 'number' && Number.isFinite(v)) {
          num += v * arm.weight;
          den += arm.weight;
        }
      }
      out[k] = den > 0 ? round3(num / den) : round3(baseVal);
    }
    return out;
  }

  const isExploring = ['thompson_explore', 'global_explore', 'conservative_explore', 'retry_explore'].includes(selectionMode);
  for (const [k, baseVal] of Object.entries(baseParams)) {
    if (typeof baseVal !== 'number' || !Number.isFinite(baseVal)) continue;
    let val = baseVal;
    if (isExploring && Object.hasOwn(EXPLORE_JITTER, k)) {
      const span = EXPLORE_JITTER[k];
      const r = typeof rng === 'function' ? Number(rng()) : 0.5;
      const safeR = Number.isFinite(r) ? Math.max(0, Math.min(1, r)) : 0.5;
      const delta = (safeR * 2 - 1) * span;
      val += delta;
    }
    out[k] = round3(val);
  }
  return out;
}

/**
 * Selects the optimal sampling profile & clamped generation params for an upcoming turn.
 */
export function selectHyperTunerParams(stateInput, {
  provider,
  objective = '',
  domain = null,
  effort = 'medium',
  manualGeneration = {},
  contextKind = 'normal', // 'normal' | 'retry' | 'arena' | 'conclave'
  previousProfileId = null,
  rng = Math.random,
} = {}) {
  const state = normalizeHyperTunerState(stateInput);
  if (state.mode === 'off') {
    return { active: false, reason: 'disabled', generation: manualGeneration || {} };
  }

  // If the user explicitly set temperature in Model Controls, respect manual control completely.
  const hasManualTemp = manualGeneration && manualGeneration.temperature !== undefined && manualGeneration.temperature !== null && manualGeneration.temperature !== '';
  if (hasManualTemp) {
    return { active: false, reason: 'manual_override', generation: manualGeneration };
  }

  const detectedDomain = domain
    ? normalizeDomain(domain)
    : normalizeDomain(classifyPromptDomain(String(objective || '')).primaryDomain);
  const modelKey = normalizeModelKey(provider);
  const family = inferModelFamily(provider?.model || modelKey || provider?.id);
  const effortKey = normalizeEffortKey(effort);

  const posteriors = PROFILE_ORDER.map(profileId =>
    computePosteriorForArm(state, { modelKey, family, domain: detectedDomain, effort: effortKey, profileId })
  );
  const sortedByMean = [...posteriors].sort((a, b) => b.mean - a.mean);
  const bestArm = sortedByMean[0];
  const bestIdx = PROFILE_ORDER.indexOf(bestArm.profileId);

  // 1. Respect explicit user pin for this (model × domain)
  const pinKey = `${modelKey}::${detectedDomain}`;
  const pinnedId = state.pins[pinKey] ?? state.pins[`${modelKey}::*`];
  let chosen = null;
  let selectionMode = 'exploit';

  if (pinnedId && PROFILE_BY_ID.has(pinnedId)) {
    chosen = posteriors.find(p => p.profileId === pinnedId) || bestArm;
    selectionMode = 'pinned';
  } else if (contextKind === 'retry' && previousProfileId && PROFILE_BY_ID.has(previousProfileId)) {
    // Posterior-ranked retry exploration: pick the strongest distinct alternative arm (can step
    // DOWN to Surgical for strict JSON/code failures OR UP to Exploratory for stuck/creative turns).
    const prevIdx = PROFILE_ORDER.indexOf(previousProfileId);
    const alternatives = posteriors.filter(p => p.profileId !== previousProfileId);
    const ranked = alternatives.map(p => {
      const dist = Math.abs(PROFILE_ORDER.indexOf(p.profileId) - prevIdx);
      return { p, score: sampleBeta(p.alpha, p.beta, rng) + (dist === 1 ? 0.04 : 0) };
    });
    ranked.sort((a, b) => b.score - a.score);
    chosen = ranked[0]?.p || bestArm;
    selectionMode = 'retry_explore';
  } else if (contextKind === 'arena' || state.mode === 'active') {
    // Full Thompson Sampling in Arena or Active mode
    const drawn = posteriors.map(p => ({ p, score: sampleBeta(p.alpha, p.beta, rng) }));
    drawn.sort((a, b) => b.score - a.score);
    chosen = drawn[0].p;
    selectionMode = chosen.profileId === bestArm.profileId ? 'exploit' : 'thompson_explore';
  } else {
    // Passive mode: Safe Adaptive Conservative Thompson Sampling.
    // Exploits ~90% when current best arm is healthy, with 3% global draw (valley-crossing) + 7% adjacent;
    // when best arm empirically underperforms (<60% after >=3 obs), widens global exploration to 28% to recover from drift/anti-prior traps.
    const underperforming = (bestArm.observations >= 3 && bestArm.mean < 0.60);
    const globalExploreProb = underperforming ? 0.28 : 0.03;
    const adjacentExploreProb = underperforming ? 0.07 : 0.07;
    const exploreRoll = rng();
    if (exploreRoll < globalExploreProb) {
      const drawn = posteriors.map(p => ({ p, score: sampleBeta(p.alpha, p.beta, rng) }));
      drawn.sort((a, b) => b.score - a.score);
      chosen = drawn[0].p;
      selectionMode = chosen.profileId === bestArm.profileId ? 'exploit' : 'global_explore';
    } else if (exploreRoll < globalExploreProb + adjacentExploreProb) {
      const adjacent = posteriors.filter(p => Math.abs(PROFILE_ORDER.indexOf(p.profileId) - bestIdx) <= 1);
      const drawn = adjacent.map(p => ({ p, score: sampleBeta(p.alpha, p.beta, rng) }));
      drawn.sort((a, b) => b.score - a.score);
      chosen = drawn[0].p;
      selectionMode = chosen.profileId === bestArm.profileId ? 'exploit' : 'conservative_explore';
    } else {
      chosen = bestArm;
      selectionMode = 'exploit';
    }
  }

  const profile = PROFILE_BY_ID.get(chosen.profileId) || HYPERTUNER_PROFILES[1];
  const refinedParams = refineContinuousProfileParams(profile, chosen, posteriors, { selectionMode, rng });
  const refinedProfile = { ...profile, params: refinedParams };
  const clamped = clampProfileToProvider(refinedProfile, provider, manualGeneration, effortKey, selectionMode === 'pinned');

  // If the target model supports none of the profile params (e.g. locked reasoning model or CLI/ACP bridge),
  // report active: false cleanly BEFORE cold-start observation so locked models never pollute posteriors.
  if (!Object.keys(clamped.applied).length) {
    return {
      active: false,
      reason: 'model_locks_sampling',
      generation: manualGeneration || {},
      meta: { modelKey, family, domain: detectedDomain, effort: effortKey, profileId: profile.id, skipped: clamped.skipped },
    };
  }

  // In Passive mode before any real data is observed for this model OR its sibling family (and not pinned/retry/arena),
  // observe passively without mutating wire defaults. Attribute the raw default observation to 'balanced' (neutral wire default)
  // rather than confounding 'surgical'/'focused' with unapplied provider defaults.
  const totalCellObs = posteriors.reduce((sum, p) => sum + (p.observations || 0), 0);
  const totalFamilyObs = posteriors.reduce((sum, p) => sum + (p.familyObservations || 0), 0);
  if (state.mode === 'passive' && selectionMode !== 'pinned' && contextKind === 'normal' && totalCellObs < 1 && totalFamilyObs < 5) {
    const defaultArm = posteriors.find(p => p.profileId === 'balanced') || chosen;
    return {
      active: false,
      observing: true,
      reason: 'passive_cold_start',
      generation: manualGeneration || {},
      receipt: {
        profileId: 'balanced',
        profileLabel: 'Balanced (Observing)',
        modelKey,
        family,
        domain: detectedDomain,
        effort: effortKey,
        selectionMode: 'observe',
        winRatePct: Math.round(defaultArm.mean * 100),
        confidencePct: 0,
        observations: 0,
        applied: {},
        skipped: clamped.skipped,
      },
    };
  }

  return {
    active: true,
    generation: clamped.generation,
    applied: clamped.applied,
    receipt: {
      profileId: profile.id,
      profileLabel: profile.label,
      modelKey,
      family,
      domain: detectedDomain,
      effort: effortKey,
      selectionMode,
      winRatePct: Math.round(chosen.mean * 100),
      confidencePct: Math.round(chosen.confidence * 100),
      observations: chosen.observations,
      applied: clamped.applied,
      skipped: clamped.skipped,
    },
  };
}

/**
 * Updates both exact-model and model-family Empirical Bayes posteriors with exponential decay.
 */
export function recordHyperTunerOutcome(stateInput, {
  provider,
  modelKey: explicitModelKey = null,
  family: explicitFamily = null,
  domain = 'general',
  effort = 'medium',
  profileId,
  signal, // key in REWARD_SIGNAL_WEIGHTS OR custom { reward, weight }
  reward: customReward = null,
  weight: customWeight = null,
} = {}) {
  const state = normalizeHyperTunerState(stateInput);
  if (!PROFILE_BY_ID.has(profileId)) return state;

  const sigSpec = typeof signal === 'string' && Object.hasOwn(REWARD_SIGNAL_WEIGHTS, signal) ? REWARD_SIGNAL_WEIGHTS[signal] : null;
  const reward = Number.isFinite(customReward) ? Math.min(1, Math.max(0, customReward)) : (sigSpec?.reward ?? null);
  const weight = Number.isFinite(customWeight) ? Math.min(2, Math.max(0.05, customWeight)) : (sigSpec?.weight ?? 0.5);
  if (reward === null) return state;

  const modelKey = normalizeModelKey(explicitModelKey || provider);
  const family = explicitFamily || inferModelFamily(provider?.model || modelKey || provider?.id);
  const dom = normalizeDomain(domain);
  const eff = normalizeEffortKey(effort);
  const now = new Date().toISOString();

  const updateMap = (map, key, wScale = 1, passiveDecay = PASSIVE_ARM_DECAY) => {
    const prevArms = map[key]?.arms || {};
    const nextArms = {};
    // Discounted Thompson Sampling: gently decay unpulled arms in the same cell so stale pre-drift
    // observations naturally relax toward the prior when provider weights change mid-flight.
    for (const [armId, entry] of Object.entries(prevArms)) {
      if (armId === profileId || !entry) continue;
      nextArms[armId] = {
        a: Math.round((entry.a * passiveDecay) * 10000) / 10000,
        b: Math.round((entry.b * passiveDecay) * 10000) / 10000,
        n: entry.n,
      };
    }
    const prev = prevArms[profileId] || { a: 0, b: 0, n: 0 };
    const w = weight * wScale;
    nextArms[profileId] = {
      a: Math.round((prev.a * DECAY + reward * w) * 10000) / 10000,
      b: Math.round((prev.b * DECAY + (1 - reward) * w) * 10000) / 10000,
      n: prev.n + 1,
    };
    map[key] = { arms: nextArms, updatedAt: now };
    // Observation-weighted eviction: protect high-observation learned cells from being evicted by 1-obs noise bursts.
    const keys = Object.keys(map);
    if (keys.length > MAX_CELLS) {
      const cellObs = (k) => Object.values(map[k]?.arms || {}).reduce((acc, x) => acc + (x?.n || 0), 0);
      keys.sort((k1, k2) => {
        const n1 = cellObs(k1), n2 = cellObs(k2);
        const tier1 = n1 >= 5 ? 1 : 0;
        const tier2 = n2 >= 5 ? 1 : 0;
        if (tier1 !== tier2) return tier1 - tier2;
        if (tier1 === 0 && n1 !== n2) return n1 - n2;
        return String(map[k1]?.updatedAt || '').localeCompare(String(map[k2]?.updatedAt || ''));
      });
      delete map[keys[0]];
    }
  };

  updateMap(state.cells, `${modelKey}::${dom}::${eff}`, 1.0, PASSIVE_ARM_DECAY);
  updateMap(state.familyCells, `${family}::${dom}::${eff}`, 0.7, FAMILY_PASSIVE_DECAY);
  state.totalObservations += 1;
  return state;
}

/** Builds a clean UI/API summary table of learned optimal profiles per (model × domain × effort). */
export function summarizeHyperTunerState(stateInput) {
  const state = normalizeHyperTunerState(stateInput);
  const rows = [];
  for (const [key, cell] of Object.entries(state.cells)) {
    const parts = key.split('::');
    if (parts.length < 3) continue;
    const effort = parts.pop();
    const domain = parts.pop();
    const modelKey = parts.join(':');
    const family = inferModelFamily(modelKey);
    const armStats = PROFILE_ORDER.map(profileId =>
      computePosteriorForArm(state, { modelKey, family, domain, effort, profileId })
    );
    armStats.sort((a, b) => b.mean - a.mean);
    const best = armStats[0];
    const totalN = Object.values(cell.arms || {}).reduce((acc, x) => acc + (x?.n || 0), 0);
    const pinKey = `${modelKey}::${domain}`;
    rows.push({
      modelKey,
      family,
      domain,
      effort,
      bestProfile: best.profileId,
      bestLabel: PROFILE_BY_ID.get(best.profileId)?.label || best.profileId,
      bestParams: PROFILE_BY_ID.get(best.profileId)?.params || {},
      winRatePct: Math.round(best.mean * 100),
      confidencePct: Math.round(best.confidence * 100),
      observations: totalN,
      pinnedProfile: state.pins[pinKey] || null,
      updatedAt: cell.updatedAt,
    });
  }
  rows.sort((a, b) => b.observations - a.observations || b.winRatePct - a.winRatePct);
  return {
    mode: state.mode,
    enabled: state.mode !== 'off',
    totalObservations: state.totalObservations,
    profiles: HYPERTUNER_PROFILES,
    pins: state.pins,
    learned: rows.slice(0, 40),
  };
}
