const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const NULL_KEY = '00000000-0000-0000-0000-000000000000';

/** Returns the lower-cased UUID, or null if the value is not a usable avatar/object key. */
export function parseUuid(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!UUID_RE.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  return lower === NULL_KEY ? null : lower;
}

export type Clock = () => number;

/** Unix seconds. */
export const systemClock: Clock = () => Math.floor(Date.now() / 1000);
