/**
 * Game rules as plain functions and numbers, with no database or HTTP in them.
 * Carried over from the original FFAP: area-based card caps, the vertical-separation
 * bonus, proportional shares between spawners, and weighted card values.
 */

export const GAME = {
  /** F$ granted once, when an avatar first registers. */
  startingBalance: 25,
  /** How long an uncollected card stays valid, in seconds. */
  cardTtlSeconds: 600,
  /** One new card per spawner per this many seconds. */
  spawnIntervalSeconds: 10,
  /** How often a spawner should send a heartbeat. */
  heartbeatSeconds: 120,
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

/** Total live cards a parcel may hold across all its spawners. */
export function parcelCap(area: number, spawnerHeights: number[], manualCap = 0): number {
  if (manualCap > 0) return Math.min(manualCap, GAME.maxParcelCap);

  const base = Math.max(1, Math.floor(Math.max(0, area) / GAME.capAreaDivisor) + GAME.capAreaAdd);
  const spread =
    spawnerHeights.length > 1 ? Math.max(...spawnerHeights) - Math.min(...spawnerHeights) : 0;
  const total = spread >= GAME.heightBonusMeters ? Math.ceil(base * GAME.heightBonusFactor) : base;
  return Math.min(total, GAME.maxParcelCap);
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

/** How many cards a spawner may be issued per minute at the normal rate. */
export function mintsPerMinute(rateMultiplier = 1): number {
  return Math.ceil((60 / GAME.spawnIntervalSeconds) * rateMultiplier);
}

const TOTAL_WEIGHT = GAME.cardValues.reduce((sum, [, weight]) => sum + weight, 0);

/** Picks a card value. `roll` must be a whole number from 0 up to, not including, cardWeightTotal(). */
export function cardValueFor(roll: number): number {
  let remaining = roll;
  for (const [value, weight] of GAME.cardValues) {
    if (remaining < weight) return value;
    remaining -= weight;
  }
  return GAME.cardValues[0]![0];
}

export function cardWeightTotal(): number {
  return TOTAL_WEIGHT;
}
