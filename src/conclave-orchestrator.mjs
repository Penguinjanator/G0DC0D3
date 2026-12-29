// Conclave v2 Lead Orchestrator prompt builder, Cross-Harness Dialect Compiler,
// reusable multi-harness playbooks, and lightweight consensus/split summarizer.

import { normalizeHarnessId } from './conclave-quotas.mjs';

export const HARNESS_DIALECTS = Object.freeze(['auto', 'xml', 'checklist', 'synthesis', 'direct']);

export const CONCLAVE_PLAYBOOKS = Object.freeze([
  {
    id: 'scout_closer',
    label: 'Scout → Closer',
    shortDesc: 'Abundant harness scouts repo & logs; frontier harness delivers final fix',
    mode: 'critique',
    template: 'First have an abundant/fast harness scout the relevant files, reproduce the issue, and return exact file paths + root cause. Then delegate the final surgical fix and verification to our strongest available frontier harness.',
  },
  {
    id: 'build_audit',
    label: 'Build → Audit',
    shortDesc: 'One model family implements in a worktree; a different family adversarially reviews',
    mode: 'critique',
    template: 'Delegate implementation in an isolated worktree to one harness family (e.g. @codex), then have a different harness family (e.g. @claude or @agy) perform an adversarial code & edge-case audit before adopting.',
  },
  {
    id: 'blind_vote',
    label: '3-Way Blind Vote',
    shortDesc: '3 distinct model families evaluate independently; surface consensus vs splits',
    mode: 'parallel',
    template: 'Run 3 independent read-only evaluations across distinct model families without sharing each other’s drafts, then synthesize consensus points, highlight any splits, and recommend the winning option.',
  },
  {
    id: 'parallel_sprint',
    label: 'Parallel Sprint',
    shortDesc: 'Split disjoint file slices across connected harnesses in parallel worktrees',
    mode: 'parallel',
    template: 'Partition this task into disjoint file slices, delegate each slice to a separate connected harness in worktree mode in parallel, verify every diff and test suite, and adopt the verified changes.',
  },
]);

export function resolveHarnessDialect(harnessId, requested = 'auto') {
  const req = String(requested || 'auto').trim().toLowerCase();
  if (req !== 'auto' && HARNESS_DIALECTS.includes(req)) return req;
  const hid = normalizeHarnessId(harnessId);
  if (hid === 'claude-code') return 'xml';
  if (hid === 'codex-cli' || hid === 'copilot-cli') return 'checklist';
  if (hid === 'antigravity-cli' || hid === 'gemini-cli') return 'synthesis';
  return 'direct';
}

function cleanList(items, maxItems = 8, maxChars = 240) {
  if (!Array.isArray(items)) return [];
  return items
    .map(item => String(item || '').trim().slice(0, maxChars))
    .filter(Boolean)
    .slice(0, maxItems);
}

/**
 * Compiles a Lead agent's delegation brief into the target harness's optimal
 * native prompt dialect without bloating context with raw chat history.
 */
export function compileHarnessBrief({
  harnessId = null,
  role = 'explore',
  mode = 'read_only',
  prompt = '',
  files = [],
  constraints = [],
  deliverable = '',
  dialect = 'auto',
} = {}) {
  const resolvedDialect = resolveHarnessDialect(harnessId, dialect);
  const cleanPrompt = String(prompt || '').trim();
  const cleanFiles = cleanList(files, 16, 200);
  const cleanConstraints = cleanList(constraints, 10, 260);
  const cleanDeliverable = String(deliverable || '').trim().slice(0, 600);
  const modeNote = mode === 'worktree'
    ? 'Isolated worktree (edits and local verification allowed; keep changes tight and scoped).'
    : 'Read-only inspection and analysis (do not modify files).';

  // If no structured extras were supplied and dialect is 'direct', keep prompt ultra-lean.
  if (resolvedDialect === 'direct' && !cleanFiles.length && !cleanConstraints.length && !cleanDeliverable) {
    return { dialect: resolvedDialect, prompt: cleanPrompt };
  }

  if (resolvedDialect === 'xml') {
    const parts = [
      `<role>${String(role || 'explore').trim()}</role>`,
      `<mode>${modeNote}</mode>`,
      `<mission>\n${cleanPrompt}\n</mission>`,
    ];
    if (cleanFiles.length) parts.push(`<focus_files>\n${cleanFiles.map(f => `- ${f}`).join('\n')}\n</focus_files>`);
    if (cleanConstraints.length) parts.push(`<constraints>\n${cleanConstraints.map(c => `- ${c}`).join('\n')}\n</constraints>`);
    if (cleanDeliverable) parts.push(`<deliverable>\n${cleanDeliverable}\n</deliverable>`);
    return { dialect: resolvedDialect, prompt: parts.join('\n\n') };
  }

  if (resolvedDialect === 'checklist') {
    const parts = [
      `ROLE: ${String(role || 'explore').trim()} | MODE: ${modeNote}`,
      `OBJECTIVE:\n${cleanPrompt}`,
    ];
    if (cleanFiles.length) parts.push(`TARGET FILES:\n${cleanFiles.map((f, i) => `${i + 1}. ${f}`).join('\n')}`);
    if (cleanConstraints.length) parts.push(`CONSTRAINTS:\n${cleanConstraints.map((c, i) => `${i + 1}. ${c}`).join('\n')}`);
    if (cleanDeliverable) parts.push(`EXPECTED OUTPUT:\n${cleanDeliverable}`);
    return { dialect: resolvedDialect, prompt: parts.join('\n\n') };
  }

  if (resolvedDialect === 'synthesis') {
    const parts = [
      `## Specialist Brief (${String(role || 'explore').trim()})`,
      `**Mode:** ${modeNote}`,
      `### Task\n${cleanPrompt}`,
    ];
    if (cleanFiles.length) parts.push(`### Relevant Files\n${cleanFiles.map(f => `- \`${f}\``).join('\n')}`);
    if (cleanConstraints.length) parts.push(`### Constraints & Decisions Locked\n${cleanConstraints.map(c => `- ${c}`).join('\n')}`);
    if (cleanDeliverable) parts.push(`### Deliverable\n${cleanDeliverable}`);
    return { dialect: resolvedDialect, prompt: parts.join('\n\n') };
  }

  // 'direct'
  const parts = [cleanPrompt];
  if (cleanFiles.length) parts.push(`Files: ${cleanFiles.join(', ')}`);
  if (cleanConstraints.length) parts.push(`Constraints: ${cleanConstraints.join('; ')}`);
  if (cleanDeliverable) parts.push(`Deliverable: ${cleanDeliverable}`);
  return { dialect: resolvedDialect, prompt: parts.join('\n') };
}

/**
 * Cache-stable Lead Coordinator doctrine injected into staticPrefix ONLY when
 * Conclave Orchestrator Mode is active and agent.spawn is available.
 */
export function buildConclaveOrchestratorDoctrine() {
  return [
    'Conclave Multi-Harness Orchestration:',
    '- You are the Lead Coordinator. Connected external agent harnesses listed under Environment are precision tools you can invoke via agent.spawn(harness, role, mode, prompt, constraints, deliverable).',
    '- Respect weekly subscription fuel: pass harness="auto" (or pick a PREFER/LOCAL harness) for repo scouting, log triage, boilerplate, and test suites; conserve CONSERVE/RESERVE frontier harnesses for hard architecture, subtle bugs, deadlocks, and final adversarial audits. Never call a COOLDOWN harness.',
    '- Send crisp, self-contained briefs (exact goal, verified file paths, locked constraints, expected deliverable) — peer harnesses do not see this conversation.',
    '- For parallel implementation across harnesses, assign disjoint file scopes in mode="worktree", inspect every returned diff, verify tests, and merge cleanly via agent.adopt.',
    '- For high-stakes work, cross-check with a different model family than the author (e.g. build on one harness, adversarial audit on another). You own the final verified answer.',
  ].join('\n');
}

function formatResetShort(ts, now = Date.now()) {
  if (!Number.isFinite(ts) || ts <= now) return '';
  const mins = Math.round((ts - now) / 60_000);
  if (mins < 90) return `resets in ${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 36) return `resets in ${hrs}h`;
  return `resets ${new Date(ts).toLocaleDateString('en-US', { weekday: 'short' })}`;
}

/**
 * Compact dynamic manifest placed in Environment tail so prompt caching stays intact.
 */
export function buildConclaveHarnessManifest(snapshot, now = Date.now()) {
  if (!snapshot || !snapshot.policy?.orchestratorEnabled) return '';
  const connected = (snapshot.harnesses || []).filter(h => h.connected);
  if (connected.length < 2) return '';
  const pacingLabel = snapshot.policy.mode === 'even_burn'
    ? `even_burn (floor ${snapshot.policy.reserveFloorPct}%)`
    : snapshot.policy.mode === 'reserve_guard'
      ? `reserve_guard (floor ${snapshot.policy.reserveFloorPct}%)`
      : 'best_first';
  const rows = connected.map(h => {
    const fuelParts = [];
    if (h.weeklyRemainingPct !== null) {
      const r = formatResetShort(h.weeklyResetsAt, now);
      fuelParts.push(`weekly ${h.weeklyRemainingPct}% left${r ? ` (${r})` : ''}`);
    }
    if (h.fiveHourRemainingPct !== null) {
      fuelParts.push(`5h ${h.fiveHourRemainingPct}% left`);
    }
    if (h.status === 'cooldown' && h.cooldownUntil) {
      fuelParts.push(`cooldown ${formatResetShort(h.cooldownUntil, now)}`);
    }
    if (!fuelParts.length) {
      fuelParts.push(h.billing === 'local' ? 'unlimited local' : h.billing === 'metered' ? 'metered API' : 'plan limits unchecked');
    }
    return `  * ${h.id} [${h.badge}] (${fuelParts.join(', ')}) — ${h.strengths}`;
  });
  return `- Conclave Harnesses (pacing: ${pacingLabel}):\n${rows.join('\n')}`;
}

/**
 * Lightweight deterministic consensus vs. disagreement analyzer across >=2 worker summaries.
 */
export function summarizeConclaveConvergence(workers = []) {
  const finished = (Array.isArray(workers) ? workers : [])
    .filter(w => w && w.status === 'completed' && typeof w.summary === 'string' && w.summary.trim().length > 20);
  if (finished.length < 2) return null;

  const stop = new Set([
    'about', 'after', 'again', 'against', 'also', 'because', 'been', 'before', 'both',
    'could', 'does', 'each', 'every', 'first', 'found', 'from', 'great', 'have', 'here',
    'instead', 'into', 'issue', 'just', 'make', 'might', 'more', 'most', 'must', 'need',
    'needs', 'never', 'only', 'other', 'over', 'please', 'point', 'really', 'right',
    'should', 'since', 'some', 'still', 'such', 'than', 'that', 'their', 'them', 'then',
    'there', 'these', 'they', 'thing', 'think', 'this', 'those', 'through', 'under',
    'used', 'using', 'very', 'were', 'what', 'when', 'where', 'which', 'while', 'will',
    'with', 'within', 'without', 'would', 'your', 'change', 'files', 'file',
    'check', 'based', 'ensure', 'current', 'state', 'system', 'result', 'summary',
  ]);
  const tokensFor = text => {
    const set = new Set();
    for (const m of String(text || '').toLowerCase().matchAll(/\b[a-z][a-z0-9._/-]{3,32}\b/g)) {
      const tok = m[0];
      if (!stop.has(tok)) set.add(tok);
    }
    return set;
  };

  const docFreq = new Map();
  const perWorker = finished.map(w => {
    const toks = tokensFor(w.summary);
    for (const t of toks) docFreq.set(t, (docFreq.get(t) || 0) + 1);
    const firstLine = w.summary.split(/\r?\n/).map(l => l.replace(/^[#*\-\d.\s]+/, '').trim()).find(l => l.length >= 16) || w.summary.slice(0, 140);
    const hasCaveat = /\b(disagree|however|instead|risk|blocker|warning|conflict|caveat|prefer|avoid|rather than)\b/i.test(w.summary);
    return {
      workerId: w.workerId,
      role: w.role || 'specialist',
      modelLabel: w.modelLabel || w.providerId || 'model',
      headline: firstLine.slice(0, 140),
      hasCaveat,
      toks,
    };
  });

  const majority = Math.max(2, Math.ceil(finished.length * 0.6));
  const sharedTerms = [...docFreq.entries()]
    .filter(([, count]) => count >= majority)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 6)
    .map(([term]) => term);

  // Measure pairwise Jaccard overlap to classify overall alignment cleanly
  let pairSum = 0, pairCount = 0;
  for (let i = 0; i < perWorker.length; i++) {
    for (let j = i + 1; j < perWorker.length; j++) {
      let inter = 0;
      for (const t of perWorker[i].toks) if (perWorker[j].toks.has(t)) inter++;
      const union = perWorker[i].toks.size + perWorker[j].toks.size - inter;
      pairSum += union > 0 ? inter / union : 0;
      pairCount++;
    }
  }
  const avgOverlap = pairCount ? pairSum / pairCount : 0;
  const anyCaveats = perWorker.some(w => w.hasCaveat);
  const alignment = avgOverlap >= 0.22 && !anyCaveats
    ? 'strong_consensus'
    : avgOverlap >= 0.12
      ? 'partial_split'
      : 'divergent';

  return {
    workerCount: finished.length,
    alignment,
    sharedTerms,
    positions: perWorker.map(({ workerId, role, modelLabel, headline, hasCaveat }) => ({
      workerId, role, modelLabel, headline, hasCaveat,
    })),
  };
}
