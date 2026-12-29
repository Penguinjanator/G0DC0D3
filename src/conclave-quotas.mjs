// Real subscription quota pacing & cross-harness fuel routing for Conclave v2.
// Honors the core invariant: NEVER fabricate plan limits from chat token counts.
// Real remaining percentages come strictly from native app planUsage() windows
// and observed rate-limit cooldowns; policies govern how Conclave routes around them.

export const QUOTA_PACING_MODES = Object.freeze(['even_burn', 'best_first', 'reserve_guard']);

export const DEFAULT_CONCLAVE_QUOTA_POLICY = Object.freeze({
  mode: 'even_burn',
  reserveFloorPct: 20,
  harnessFloors: Object.freeze({}),
  orchestratorEnabled: true,
  preferNativeDialect: true,
});

export const HARNESS_CATALOG = Object.freeze([
  {
    id: 'claude-code',
    usageKey: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude',
    mention: '@claude',
    dialect: 'xml',
    billing: 'subscription',
    strengths: 'hard architecture, subtle debugging, final adversarial audit',
    roleAffinity: Object.freeze({ reviewer: 18, security: 16, architect: 18, builder: 14, explore: 8, uncensored: 2 }),
  },
  {
    id: 'codex-cli',
    usageKey: 'codex',
    label: 'Codex',
    shortLabel: 'Codex',
    mention: '@codex',
    dialect: 'checklist',
    billing: 'subscription',
    strengths: 'fast parallel codegen, test suites, surgical refactors',
    roleAffinity: Object.freeze({ builder: 18, tester: 18, reviewer: 14, explore: 12, architect: 12, uncensored: 4 }),
  },
  {
    id: 'antigravity-cli',
    usageKey: 'antigravity-cli',
    label: 'Antigravity',
    shortLabel: 'AGY',
    mention: '@agy',
    dialect: 'synthesis',
    billing: 'subscription',
    strengths: 'large-context multi-file synthesis, UI/visual inspection, planning',
    roleAffinity: Object.freeze({ explore: 18, researcher: 18, architect: 15, builder: 14, reviewer: 13, uncensored: 4 }),
  },
  {
    id: 'gemini-cli',
    usageKey: 'gemini-cli',
    label: 'Gemini CLI',
    shortLabel: 'Gemini',
    mention: '@gemini',
    dialect: 'synthesis',
    billing: 'subscription',
    strengths: 'wide-context repo scouting, docs synthesis, cross-file analysis',
    roleAffinity: Object.freeze({ explore: 16, researcher: 16, builder: 10, reviewer: 10, uncensored: 3 }),
  },
  {
    id: 'grok-cli',
    usageKey: 'grok-cli',
    label: 'Grok CLI',
    shortLabel: 'Grok',
    mention: '@grok',
    dialect: 'direct',
    billing: 'subscription',
    strengths: 'rapid technical triage, security & red-team analysis',
    roleAffinity: Object.freeze({ security: 16, explore: 13, reviewer: 12, builder: 11, uncensored: 14 }),
  },
  {
    id: 'copilot-cli',
    usageKey: 'copilot-cli',
    label: 'GitHub Copilot',
    shortLabel: 'Copilot',
    mention: '@copilot',
    dialect: 'checklist',
    billing: 'subscription',
    strengths: 'repo edits, PR/git workflows, test generation',
    roleAffinity: Object.freeze({ builder: 12, tester: 14, explore: 10, reviewer: 10, uncensored: 2 }),
  },
  {
    id: 'venice',
    usageKey: 'venice',
    label: 'Venice Private',
    shortLabel: 'Venice',
    mention: '@venice',
    dialect: 'direct',
    billing: 'metered',
    strengths: 'uncensored red-teaming, zero-data-retention scouting & rapid drafts',
    roleAffinity: Object.freeze({ uncensored: 22, security: 16, explore: 12, researcher: 12, builder: 10, reviewer: 10 }),
  },
  {
    id: 'local',
    usageKey: 'local',
    label: 'Local Engine',
    shortLabel: 'Local',
    mention: '@local',
    dialect: 'direct',
    billing: 'local',
    strengths: 'air-gapped zero-cost scouting, boilerplate, local iteration',
    roleAffinity: Object.freeze({ explore: 12, uncensored: 14, builder: 8, reviewer: 8 }),
  },
]);

const HARNESS_BY_ID = new Map(HARNESS_CATALOG.map(h => [h.id, h]));
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

export function normalizeHarnessId(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'auto') return 'auto';
  if (s === 'claude' || s === 'claude-code' || s === 'anthropic' || s === '@claude') return 'claude-code';
  if (s === 'codex' || s === 'codex-cli' || s === '@codex') return 'codex-cli';
  if (s === 'agy' || s === 'antigravity' || s === 'antigravity-cli' || s === '@agy') return 'antigravity-cli';
  if (s === 'gemini' || s === 'gemini-cli' || s === '@gemini') return 'gemini-cli';
  if (s === 'grok' || s === 'grok-cli' || s === '@grok') return 'grok-cli';
  if (s === 'copilot' || s === 'copilot-cli' || s === '@copilot') return 'copilot-cli';
  if (s === 'venice' || s === 'venice-catalog' || s === '@venice') return 'venice';
  if (s === 'local' || s === 'ollama' || s === 'lms' || s === 'local-engine' || s === '@local') return 'local';
  return HARNESS_BY_ID.has(s) ? s : null;
}

export function harnessIdForProvider(provider) {
  if (!provider) return null;
  const kind = String(provider.kind || '').toLowerCase();
  const id = String(provider.id || '').toLowerCase();
  if (kind === 'claude' || id.startsWith('claude-code')) return 'claude-code';
  if (kind === 'codex' || id.startsWith('codex-cli')) return 'codex-cli';
  if (kind === 'antigravity-cli' || id.startsWith('antigravity')) return 'antigravity-cli';
  if (kind === 'gemini-cli' || id.startsWith('gemini-cli')) return 'gemini-cli';
  if (kind === 'grok-cli' || id.startsWith('grok-cli')) return 'grok-cli';
  if (kind === 'copilot-cli' || id.startsWith('copilot-cli')) return 'copilot-cli';
  if (id.startsWith('venice') || /venice\.ai/i.test(String(provider.baseUrl || ''))) return 'venice';
  if (kind === 'local' || id.startsWith('local:') || id.startsWith('ollama:') || id.startsWith('local-engine')) return 'local';
  return null;
}

export function normalizeConclaveQuotaPolicy(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = QUOTA_PACING_MODES.includes(src.mode) ? src.mode : DEFAULT_CONCLAVE_QUOTA_POLICY.mode;
  const floorRaw = Number(src.reserveFloorPct);
  const reserveFloorPct = Number.isFinite(floorRaw)
    ? Math.max(0, Math.min(80, Math.round(floorRaw)))
    : DEFAULT_CONCLAVE_QUOTA_POLICY.reserveFloorPct;
  const harnessFloors = {};
  if (src.harnessFloors && typeof src.harnessFloors === 'object' && !Array.isArray(src.harnessFloors)) {
    for (const [k, v] of Object.entries(src.harnessFloors)) {
      if (v === null || v === undefined || v === '') continue;
      const hid = normalizeHarnessId(k);
      const num = Number(v);
      if (hid && hid !== 'auto' && Number.isFinite(num)) {
        harnessFloors[hid] = Math.max(0, Math.min(80, Math.round(num)));
      }
    }
  }
  const orchestratorEnabled = typeof src.orchestratorEnabled === 'boolean'
    ? src.orchestratorEnabled
    : DEFAULT_CONCLAVE_QUOTA_POLICY.orchestratorEnabled;
  const preferNativeDialect = typeof src.preferNativeDialect === 'boolean'
    ? src.preferNativeDialect
    : DEFAULT_CONCLAVE_QUOTA_POLICY.preferNativeDialect;
  return { mode, reserveFloorPct, harnessFloors, orchestratorEnabled, preferNativeDialect };
}

export function parseRateLimitCooldown(errorOrMessage, now = Date.now()) {
  const raw = typeof errorOrMessage === 'string'
    ? errorOrMessage
    : `${errorOrMessage?.code || ''} ${errorOrMessage?.message || ''} ${errorOrMessage?.stderr || ''}`;
  const text = String(raw || '');
  const isLimit = /(?:429|rate[_\s-]?limit|quota|too many requests|usage limit|limit reached|try again in|resets?\s+(?:in|at))/i.test(text);
  if (!isLimit) return null;
  const secMatch = /(?:retry[-_\s]?after[:\s]+|try again in\s+|wait\s+)(\d+)\s*(?:s|sec|seconds?)\b/i.exec(text);
  if (secMatch) {
    const ms = Math.max(15_000, Math.min(6 * 3600_000, Number(secMatch[1]) * 1000));
    return { cooldownUntil: now + ms, reason: text.trim().slice(0, 180) };
  }
  const minMatch = /(?:try again in|resets? in|wait)\s+(\d+)\s*(?:m|min|minutes?)\b/i.exec(text);
  if (minMatch) {
    const ms = Math.max(60_000, Math.min(6 * 3600_000, Number(minMatch[1]) * 60_000));
    return { cooldownUntil: now + ms, reason: text.trim().slice(0, 180) };
  }
  const hrMatch = /(?:try again in|resets? in|wait)\s+(\d+(?:\.\d+)?)\s*(?:h|hr|hours?)\b/i.exec(text);
  if (hrMatch) {
    const ms = Math.max(60_000, Math.min(24 * 3600_000, Math.round(Number(hrMatch[1]) * 3600_000)));
    return { cooldownUntil: now + ms, reason: text.trim().slice(0, 180) };
  }
  // Conservative default cooldown when a 429 / quota limit has no explicit duration
  return { cooldownUntil: now + 5 * 60_000, reason: text.trim().slice(0, 180) || 'Rate limit observed' };
}

function pickPrimaryWindow(windows = [], period = 'Weekly', now = Date.now()) {
  const matches = (Array.isArray(windows) ? windows : [])
    .filter(w => w && w.period === period && Number.isFinite(w.remaining) && (!w.resetsAt || w.resetsAt > now));
  if (!matches.length) return null;
  // When multiple buckets exist (e.g. Opus vs Sonnet, or Gemini vs Claude & GPT),
  // report the tightest remaining bucket as the primary guardrail while preserving all windows.
  return [...matches].sort((a, b) => a.remaining - b.remaining)[0];
}

export function evaluateHarnessFuel(harnessMeta, {
  windows = [],
  policy = DEFAULT_CONCLAVE_QUOTA_POLICY,
  cooldown = null,
  connected = false,
  providerIds = [],
  now = Date.now(),
} = {}) {
  const normPolicy = normalizeConclaveQuotaPolicy(policy);
  const floor = Object.hasOwn(normPolicy.harnessFloors, harnessMeta.id)
    ? normPolicy.harnessFloors[harnessMeta.id]
    : normPolicy.reserveFloorPct;
  const activeCooldown = cooldown && Number(cooldown.cooldownUntil) > now ? cooldown : null;
  const validWindows = (Array.isArray(windows) ? windows : [])
    .filter(w => w && Number.isFinite(w.remaining) && (!w.resetsAt || w.resetsAt > now));
  const weekly = pickPrimaryWindow(validWindows, 'Weekly', now);
  const fiveHour = pickPrimaryWindow(validWindows, '5h', now);

  // Calculate honest pace delta ONLY when a real resetsAt timestamp is reported by the CLI.
  // Positive paceDeltaPct = ahead of weekly budget (more fuel left than time left in week).
  // Negative paceDeltaPct = burning faster than even weekly pace.
  let expectedRemainingPct = null;
  let paceDeltaPct = null;
  if (weekly && weekly.resetsAt && weekly.resetsAt > now) {
    const timeLeftFraction = Math.max(0, Math.min(1, (weekly.resetsAt - now) / SEVEN_DAYS_MS));
    expectedRemainingPct = Math.round(timeLeftFraction * 100);
    paceDeltaPct = Math.round(weekly.remaining - expectedRemainingPct);
  } else if (fiveHour && fiveHour.resetsAt && fiveHour.resetsAt > now) {
    const timeLeftFraction = Math.max(0, Math.min(1, (fiveHour.resetsAt - now) / FIVE_HOURS_MS));
    expectedRemainingPct = Math.round(timeLeftFraction * 100);
    paceDeltaPct = Math.round(fiveHour.remaining - expectedRemainingPct);
  }

  let status = 'unknown';
  let badge = 'UNCHECKED';
  if (!connected) {
    status = 'disconnected';
    badge = 'OFFLINE';
  } else if (activeCooldown || (fiveHour && fiveHour.remaining <= 1) || (weekly && weekly.remaining <= 1)) {
    status = 'cooldown';
    badge = 'COOLDOWN';
  } else if (harnessMeta.billing === 'local') {
    status = 'local';
    badge = 'LOCAL';
  } else if (harnessMeta.billing === 'metered') {
    status = 'metered';
    badge = 'API';
  } else if (!weekly && !fiveHour) {
    status = 'unknown';
    badge = 'READY';
  } else {
    const tightest = Math.min(
      weekly ? weekly.remaining : 100,
      fiveHour ? fiveHour.remaining : 100,
    );
    if (tightest <= floor) {
      status = 'reserved';
      badge = 'RESERVE';
    } else if ((paceDeltaPct !== null && paceDeltaPct <= -12) || tightest <= floor + 15) {
      status = 'conserve';
      badge = 'CONSERVE';
    } else if ((paceDeltaPct !== null && paceDeltaPct >= 8) || tightest >= 65) {
      status = 'ahead';
      badge = 'PREFER';
    } else {
      status = 'on_pace';
      badge = 'READY';
    }
  }

  return {
    id: harnessMeta.id,
    usageKey: harnessMeta.usageKey,
    label: harnessMeta.label,
    shortLabel: harnessMeta.shortLabel,
    mention: harnessMeta.mention,
    dialect: harnessMeta.dialect,
    billing: harnessMeta.billing,
    strengths: harnessMeta.strengths,
    connected,
    providerIds: [...providerIds],
    floorPct: floor,
    weeklyRemainingPct: weekly ? Math.round(weekly.remaining) : null,
    weeklyResetsAt: weekly?.resetsAt || null,
    fiveHourRemainingPct: fiveHour ? Math.round(fiveHour.remaining) : null,
    fiveHourResetsAt: fiveHour?.resetsAt || null,
    expectedRemainingPct,
    paceDeltaPct,
    windows: validWindows.map(w => ({
      group: w.group || '',
      period: w.period,
      remaining: Math.round(w.remaining),
      resetsAt: w.resetsAt || null,
      checkedAt: w.checkedAt || null,
    })),
    cooldownUntil: activeCooldown?.cooldownUntil || null,
    cooldownReason: activeCooldown?.reason || null,
    status,
    badge,
  };
}

export function rankHarnessesByQuota(harnesses = [], {
  policy = DEFAULT_CONCLAVE_QUOTA_POLICY,
  role = 'explore',
  explicitHarness = null,
} = {}) {
  const normPolicy = normalizeConclaveQuotaPolicy(policy);
  const roleKey = String(role || 'explore').trim().toLowerCase();
  const explicitId = normalizeHarnessId(explicitHarness);

  const scored = (Array.isArray(harnesses) ? harnesses : [])
    .filter(h => h && h.connected && Array.isArray(h.providerIds) && h.providerIds.length > 0)
    .map(h => {
      const meta = HARNESS_BY_ID.get(h.id);
      const affinity = meta?.roleAffinity?.[roleKey] ?? 10;
      const isExplicit = Boolean(explicitId && explicitId !== 'auto' && h.id === explicitId);
      const blockedByCooldown = h.status === 'cooldown';
      const blockedByReserve = !isExplicit
        && h.status === 'reserved'
        && (normPolicy.mode === 'reserve_guard' || normPolicy.mode === 'even_burn');

      let score = affinity * 2;
      if (isExplicit) score += 200;
      if (blockedByCooldown) score -= 500;
      if (blockedByReserve) score -= 250;

      if (normPolicy.mode === 'even_burn') {
        if (h.status === 'ahead') score += 32;
        else if (h.status === 'on_pace') score += 14;
        else if (h.status === 'conserve') score -= 18;
        else if (h.status === 'local') score += (roleKey === 'explore' || roleKey === 'tester' ? 16 : 4);
        else if (h.status === 'metered') score += (roleKey === 'uncensored' || roleKey === 'security' ? 20 : 2);
        if (typeof h.paceDeltaPct === 'number') {
          score += Math.max(-25, Math.min(25, Math.round(h.paceDeltaPct * 0.5)));
        } else if (typeof h.weeklyRemainingPct === 'number') {
          score += Math.round((h.weeklyRemainingPct - 50) * 0.35);
        }
      } else if (normPolicy.mode === 'reserve_guard') {
        if (h.status === 'conserve') score -= 28;
        if (h.status === 'ahead') score += 20;
        if (h.status === 'local') score += 18;
      } else {
        // best_first: favor capability/role affinity, only lightly break ties with fuel
        if (typeof h.weeklyRemainingPct === 'number') {
          score += Math.round((h.weeklyRemainingPct - 50) * 0.08);
        }
      }

      return {
        ...h,
        routingScore: score,
        eligible: !blockedByCooldown && !blockedByReserve,
        blockedReason: blockedByCooldown
          ? 'In rate-limit cooldown'
          : blockedByReserve
            ? `At or below ${h.floorPct}% reserve floor`
            : null,
      };
    });

  scored.sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.routingScore - a.routingScore || a.id.localeCompare(b.id));
  return scored;
}

export function buildConclaveQuotaSnapshot({
  providers = [],
  usageByKind = {},
  cooldowns = new Map(),
  policy = DEFAULT_CONCLAVE_QUOTA_POLICY,
  now = Date.now(),
  refreshedAt = null,
} = {}) {
  const normPolicy = normalizeConclaveQuotaPolicy(policy);
  const grouped = new Map();
  for (const p of providers) {
    if (!p || p.available === false || p.closed || p.kind === 'scripted') continue;
    const hid = harnessIdForProvider(p);
    if (!hid) continue;
    let list = grouped.get(hid);
    if (!list) { list = []; grouped.set(hid, list); }
    list.push(p.id);
  }

  const harnesses = HARNESS_CATALOG.map(meta => {
    const providerIds = grouped.get(meta.id) || [];
    const windows = usageByKind?.[meta.usageKey] || usageByKind?.[meta.id] || [];
    const cooldown = cooldowns instanceof Map ? cooldowns.get(meta.id) : cooldowns?.[meta.id];
    return evaluateHarnessFuel(meta, {
      windows,
      policy: normPolicy,
      cooldown,
      connected: providerIds.length > 0,
      providerIds,
      now,
    });
  });

  const connectedCount = harnesses.filter(h => h.connected).length;
  return {
    policy: normPolicy,
    harnesses,
    connectedCount,
    refreshedAt,
  };
}
