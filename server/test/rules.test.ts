import { describe, expect, it } from 'vitest';
import { cardValueFor, cardWeightTotal, effectiveCap, GAME, mintsPerMinute, parcelCap, splitShares } from '../src/game/rules.ts';

describe('parcel cap', () => {
  it('grows with parcel area', () => {
    expect(parcelCap(0, [20])).toBe(1);
    expect(parcelCap(274, [20])).toBe(1);
    expect(parcelCap(275, [20])).toBe(2);
    expect(parcelCap(1024, [20])).toBe(4);
    expect(parcelCap(4096, [20])).toBe(15);
    expect(parcelCap(65536, [20])).toBe(100);
  });

  it('adds a quarter when spawners are 100 m apart vertically', () => {
    expect(parcelCap(4096, [20, 119])).toBe(15);
    expect(parcelCap(4096, [20, 120])).toBe(19);
    expect(parcelCap(4096, [500, 20, 60])).toBe(19);
  });

  it('uses an admin override when set, within the global limit', () => {
    expect(parcelCap(4096, [20], 40)).toBe(40);
    expect(parcelCap(4096, [20], 5000)).toBe(GAME.maxParcelCap);
  });
});

describe('share split', () => {
  it('gives a lone spawner the whole cap', () => {
    expect(splitShares(15, [15])).toEqual([15]);
    expect(splitShares(15, [3])).toEqual([15]);
  });

  it('splits in proportion and always sums to the cap', () => {
    expect(splitShares(15, [10, 5])).toEqual([10, 5]);
    expect(splitShares(10, [1, 1, 1])).toEqual([4, 3, 3]);
    for (const total of [1, 7, 19, 100]) {
      for (const declared of [[5], [1, 9], [3, 3, 3], [15, 2, 40, 1]]) {
        expect(splitShares(total, declared).reduce((a, b) => a + b, 0)).toBe(total);
      }
    }
  });

  it('treats a missing declaration as the smallest weight', () => {
    expect(splitShares(6, [0, 0])).toEqual([3, 3]);
    expect(splitShares(4, [3, 0])).toEqual([3, 1]);
  });

  it('never lets a spawner exceed what its owner declared', () => {
    expect(effectiveCap(15, 4)).toBe(4);
    expect(effectiveCap(3, 15)).toBe(3);
    expect(effectiveCap(7, 0)).toBe(7);
  });
});

describe('card values', () => {
  it('maps every roll to a listed value with the configured odds', () => {
    const counts = new Map<number, number>();
    for (let roll = 0; roll < cardWeightTotal(); roll++) {
      const value = cardValueFor(roll);
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({ 1: 850, 5: 100, 10: 35, 25: 10, 50: 5 });
  });

  it('issues one card per spawn interval', () => {
    expect(mintsPerMinute()).toBe(6);
    expect(mintsPerMinute(3)).toBe(18);
  });
});
