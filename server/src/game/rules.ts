/**
 * Game rules as plain functions and numbers, with no database or HTTP in them.
 * Carried over from the original FFAP: area-based card caps, the vertical-separation
 * bonus, proportional shares between spawners, and weighted card values.
 */

export const GAME = {
  /** F$ granted once, when an avatar first registers. */
  startingBalance: 25,
  /** F$ an avatar may claim once a week at a terminal. The week turns over on Monday at midnight SLT. */
  weeklyAllotment: 100,
  /** The most a single hunt card may pay. */
  maxHuntValue: 100,
  /** How long an uncollected card stays valid, in seconds. */
  cardTtlSeconds: 600,
  /** One new card per spawner per this many seconds. */
  spawnIntervalSeconds: 10,
  /** How often a spawner should send a heartbeat. Also the longest a "start now" frenzy takes to show. */
  heartbeatSeconds: 60,
  /** A spawner silent for longer than this no longer counts on its parcel. */
  spawnerStaleSeconds: 240,
  /** Most card tokens handed out by a single mint call. */
  maxMintBatch: 5,
  /** Parcel cap = floor(area / divisor) + add. */
  capAreaDivisor: 275,
  capAreaAdd: 1,
  /** Spawners at least this far apart vertically earn the parcel a bonus. */
  heightBonusMeters: 100,
  heightBonusFactor: 1.25,
  /** No parcel may hold more live cards than this, whatever its size or settings. */
  maxParcelCap: 100,
  /** Card value and its relative weight. Weights are in tenths of a percent. */
  cardValues: [
    [1, 850],
    [5, 100],
    [10, 35],
    [25, 10],
    [50, 5],
  ] as ReadonlyArray<readonly [value: number, weight: number]>,
} as const;

export const VALUE_MODES = ['normal', 'extra', 'max', 'obama'] as const;
export type ValueMode = (typeof VALUE_MODES)[number];

/** Card value odds during a frenzy, by the value mode its owner paid for. Same units as GAME.cardValues. */
export const VALUE_PROFILES: Record<ValueMode, ReadonlyArray<readonly [value: number, weight: number]>> = {
  normal: GAME.cardValues,
  extra: [[1, 600], [5, 180], [10, 140], [25, 70], [50, 10]],
  max: [[1, 300], [5, 340], [10, 200], [25, 140], [50, 20]],
  obama: [[1, 100], [5, 250], [10, 350], [25, 250], [50, 50]],
};

export const FRENZY = {
  /** What one frenzy token costs. */
  lindenPerToken: 100,
  fsPerToken: 1000,
  /** A frenzy multiplies the spawn rate and the parcel cap by a whole number in this range. */
  minMult: 1,
  maxMult: 5,
  /** Length in minutes: a multiple of the step, within the limits. */
  durationStep: 10,
  minDuration: 10,
  maxDuration: 180,
  /** Extra tokens for better card values, added to the rate cost. */
  tierCost: { normal: 0, extra: 1, max: 2, obama: 4 } as Record<ValueMode, number>,
  /** A frenzy booked for later must start at least this far ahead, and no further than the limit. */
  minLeadSeconds: 300,
  maxAheadSeconds: 30 * 86400,
  /** Spawners never rez cards faster than this, whatever the multiplier. */
  minIntervalSeconds: 2,
} as const;

/** Tokens a frenzy costs: one per extra multiple of the rate per 20 minutes, plus the value tier. */
export function frenzyCost(mult: number, durationMinutes: number, mode: ValueMode): number {
  return Math.ceil((mult - 1) * (durationMinutes / 20) + FRENZY.tierCost[mode]);
}

/** Seconds between cards for a spawner under a rate multiplier. */
export function spawnInterval(mult = 1): number {
  return Math.max(FRENZY.minIntervalSeconds, Math.round(GAME.spawnIntervalSeconds / mult));
}

/** Total live cards a parcel may hold across all its spawners. A frenzy multiplies it. */
export function parcelCap(area: number, spawnerHeights: number[], manualCap = 0, mult = 1): number {
  let total: number;
  if (manualCap > 0) {
    total = manualCap;
  } else {
    const base = Math.max(1, Math.floor(Math.max(0, area) / GAME.capAreaDivisor) + GAME.capAreaAdd);
    const spread =
      spawnerHeights.length > 1 ? Math.max(...spawnerHeights) - Math.min(...spawnerHeights) : 0;
    total = spread >= GAME.heightBonusMeters ? Math.ceil(base * GAME.heightBonusFactor) : base;
  }
  return Math.min(Math.ceil(total * mult), GAME.maxParcelCap);
}

/**
 * Splits a parcel's cap between its spawners in proportion to what each declared.
 * The shares always sum to exactly `total`. A declared value of zero or less counts as 1.
 * Callers must pass spawners in a stable order so the leftover cards land consistently.
 */
export function splitShares(total: number, declared: number[]): number[] {
  if (declared.length === 0) return [];
  const weights = declared.map((d) => (d > 0 ? Math.floor(d) : 1));
  const sum = weights.reduce((a, b) => a + b, 0);
  const shares = weights.map((w) => Math.floor((w * total) / sum));
  let leftover = total - shares.reduce((a, b) => a + b, 0);
  for (let i = 0; leftover > 0; i = (i + 1) % shares.length, leftover--) shares[i]!++;
  return shares;
}

/** A spawner never holds more than its owner declared, even if its share is larger. */
export function effectiveCap(share: number, declared: number): number {
  return declared > 0 ? Math.min(share, Math.floor(declared)) : share;
}

/** How many cards a spawner may be issued per minute. */
export function mintsPerMinute(rateMultiplier = 1): number {
  return Math.ceil(60 / spawnInterval(rateMultiplier));
}

/** Picks a card value. `roll` must be a whole number from 0 up to, not including, cardWeightTotal(mode). */
export function cardValueFor(roll: number, mode: ValueMode = 'normal'): number {
  const profile = VALUE_PROFILES[mode];
  let remaining = roll;
  for (const [value, weight] of profile) {
    if (remaining < weight) return value;
    remaining -= weight;
  }
  return profile[0]![0];
}

export function cardWeightTotal(mode: ValueMode = 'normal'): number {
  return VALUE_PROFILES[mode].reduce((sum, [, weight]) => sum + weight, 0);
}
