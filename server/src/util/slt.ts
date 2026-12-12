/** Second Life Time is US Pacific time, with daylight saving. */
const SLT_ZONE = 'America/Los_Angeles';

const display = new Intl.DateTimeFormat('en-US', {
  timeZone: SLT_ZONE,
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const wallClock = new Intl.DateTimeFormat('en-US', {
  timeZone: SLT_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** "Dec 12, 6:30 PM SLT" */
export function formatSlt(ts: number): string {
  return `${display.format(new Date(ts * 1000))} SLT`;
}

/** Seconds SLT is behind UTC at the given instant (28800 in winter, 25200 in summer). */
function offsetAt(ts: number): number {
  const parts = wallClock.formatToParts(new Date(ts * 1000));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) / 1000;
  return ts - wall;
}

/** Unix time of the most recent Monday 00:00 SLT at or before the given instant. */
export function sltWeekStart(ts: number): number {
  const parts = wallClock.formatToParts(new Date(ts * 1000));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  // Work in "wall-clock as if UTC" to find the Monday, then convert that wall time back.
  const wallMidnight = Date.UTC(part('year'), part('month') - 1, part('day')) / 1000;
  const daysSinceMonday = (new Date(wallMidnight * 1000).getUTCDay() + 6) % 7;
  const monday = new Date((wallMidnight - daysSinceMonday * 86400) * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return sltToUnix(`${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}T00:00`)!;
}

/**
 * Converts a wall-clock time in SLT, as an <input type="datetime-local"> gives it
 * ("2026-12-12T18:30"), to Unix seconds. Returns undefined if it is not in that form.
 */
export function sltToUnix(local: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local.trim());
  if (!m) return undefined;
  const [, year, month, day, hour, minute] = m.map(Number) as [number, number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return undefined;
  const asUtc = Date.UTC(year, month - 1, day, hour, minute) / 1000;
  // Two passes, so a time just after a daylight-saving change gets the offset in force then.
  const guess = asUtc + offsetAt(asUtc);
  return asUtc + offsetAt(guess);
}
