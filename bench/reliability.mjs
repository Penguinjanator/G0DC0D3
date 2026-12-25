// Keep unknown verdicts distinct from failures. Incomplete case groups never
// enter the all/any comparison. Counts also expose the full planned denominator.
export function planAttempts(cases, attempts = 1) {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) throw new Error('--attempts must be an integer from 1 to 5.');
  const used = new Set();
  for (const c of cases) {
    const key = typeof c?.id === 'string' ? c.id.toLowerCase() : '';
    if (!/^[a-z0-9_-][a-z0-9_.-]*$/.test(key) || key === 'summary' || used.has(key)) {
      throw new Error('Provide unique file-friendly case IDs other than summary.');
    }
    const timeout = c.budget?.timeoutMs ?? 420000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647) throw new Error(`Invalid timeoutMs for ${key}.`);
    used.add(key);
  }
  // Interleave cases so one slow task is not immediately retried in a burst.
  return Array.from({ length: attempts }, (_, i) => cases.map(c => ({
    item: c, attempt: i + 1, file: attempts === 1 ? `${c.id}.json` : `${c.id}.${i + 1}.json`,
  }))).flat();
}

function totals(groups) {
  const verdicts = groups.flat();
  const complete = groups.filter(g => g.every(v => typeof v === 'boolean'));
  return {
    passed: verdicts.filter(v => v === true).length,
    failed: verdicts.filter(v => v === false).length,
    unknown: verdicts.filter(v => typeof v !== 'boolean').length,
    completeCases: complete.length,
    all: complete.filter(g => g.every(Boolean)).length,
    any: complete.filter(g => g.some(Boolean)).length,
    mixed: complete.filter(g => g.includes(true) && g.includes(false)).length,
  };
}

export function summarizeAttempts(plan, results) {
  const groups = new Map();
  for (const { item, attempt } of plan) {
    if (!groups.has(item.id)) groups.set(item.id, []);
    groups.get(item.id).push(null);
    if (groups.get(item.id).length !== attempt) throw new Error('Unexpected attempt order.');
  }
  for (const row of results) {
    const slots = groups.get(row.id);
    if (slots?.[row.attempt - 1] !== null) throw new Error('Duplicate or unplanned benchmark result.');
    slots[row.attempt - 1] = row;
  }
  const cases = [...groups.values()];
  const durations = results.map(r => r.durationMs).filter(Number.isFinite).sort((a, b) => a - b);
  const percentile = q => durations[Math.ceil(q * durations.length) - 1] ?? null;
  return {
    cases: cases.length, planned: plan.length, recorded: results.length, remaining: plan.length - results.length,
    timedOut: results.filter(r => r.status === 'timed_out').length,
    withRecovery: results.filter(r => r.recoveries > 0 || r.switches > 0).length,
    candidateMs: { p50: percentile(0.50), p95: percentile(0.95) },
    requirements: totals(cases.map(group => group.map(r => r?.hasRequirements ? r.requirementsMet : null))),
    graded: totals(cases.map(group => group.map(r => r?.grade?.passed))),
  };
}
