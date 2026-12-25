export function parseTemporalFilter(query = '', nowMs = Date.now()) {
  const q = String(query || '').toLowerCase();
  if (!q.trim()) return null;
  const DAY = 86400000;
  const HR = 3600000;
  const now = new Date(nowMs);
  // Local calendar boundaries can be 23 or 25 hours apart. End times are exclusive.
  const day = delta => new Date(now.getFullYear(), now.getMonth(), now.getDate() + delta).getTime();
  const month = delta => new Date(now.getFullYear(), now.getMonth() + delta, 1).getTime();
  const isoMatch = q.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (isoMatch) {
    const [year, monthNumber, date] = isoMatch.slice(1).map(Number);
    const start = new Date(year, monthNumber - 1, date);
    const end = new Date(year, monthNumber - 1, date + 1);
    // Impossible dates must not silently roll into another month.
    return { afterMs: start.getTime(), beforeMs: start.getMonth() === monthNumber - 1 && start.getDate() === date ? end.getTime() : start.getTime(), label: isoMatch[0] };
  }
  const pastN = q.match(/\b(?:last|past)\s+(\d{1,3})\s+(hour|hours|hr|hrs|day|days|week|weeks|month|months)\b/);
  if (pastN) {
    const n = Math.max(1, Math.min(365, Number(pastN[1]) || 1));
    const unit = pastN[2];
    const span = unit.startsWith('hour') || unit.startsWith('hr') ? n * HR
      : unit.startsWith('week') ? n * 7 * DAY
      : unit.startsWith('month') ? n * 30 * DAY
      : n * DAY;
    return { afterMs: nowMs - span, beforeMs: nowMs + 1, label: pastN[0] };
  }
  const relative = q.match(/\b(yesterday|today|(?:last|this)\s+(?:week|month))\b/);
  if (relative) {
    const label = relative[0];
    const prev = label.startsWith('last');
    if (label.endsWith('month')) return { afterMs: month(prev ? -1 : 0), beforeMs: prev ? month(0) : nowMs + 1, label };
    if (label.endsWith('week')) {
      const monday = -((now.getDay() + 6) % 7);
      return { afterMs: day(prev ? monday - 7 : monday), beforeMs: prev ? day(monday) : nowMs + 1, label };
    }
    return label === 'yesterday' ? { afterMs: day(-1), beforeMs: day(0), label } : { afterMs: day(0), beforeMs: nowMs + 1, label };
  }
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const monthMatch = q.match(/\bin\s+(january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+(20\d{2}))?\b/);
  if (monthMatch) {
    const mIdx = MONTHS.indexOf(monthMatch[1]);
    const nowDate = new Date(nowMs);
    const year = monthMatch[2] ? Number(monthMatch[2]) : (mIdx > nowDate.getMonth() ? nowDate.getFullYear() - 1 : nowDate.getFullYear());
    const start = new Date(year, mIdx, 1).getTime();
    const end = new Date(year, mIdx + 1, 1).getTime();
    return { afterMs: start, beforeMs: end, label: monthMatch[0] };
  }
  return null;
}
