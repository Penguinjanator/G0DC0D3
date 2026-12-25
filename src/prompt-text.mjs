// Keep final constraints when a long brief must fit a fixed character budget.
export function clipMiddle(text, limit) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  const marker = '\n[… omitted …]\n';
  const room = limit - marker.length;
  if (room < 2) return value.slice(0, Math.max(0, limit));
  const start = Math.floor(room * 2 / 3);
  return value.slice(0, start) + marker + value.slice(start - room);
}
