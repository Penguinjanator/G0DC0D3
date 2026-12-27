// The user's own calendar day. toISOString() gives the day in UTC, which is
// already tomorrow on an American evening and still yesterday on an Asian morning.
const two = n => String(n).padStart(2, '0');

export const localDate = (date = new Date()) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;

/** What the model is told about today: weekday, date and time zone. */
export function todayLine(date = new Date()) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${date.toLocaleDateString('en-US', { weekday: 'long' })} ${localDate(date)}${zone ? ` (${zone})` : ''}`;
}
