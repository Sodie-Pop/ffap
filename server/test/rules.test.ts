import { describe, expect, it } from 'vitest';
import {
  cardValueFor,
  cardWeightTotal,
  effectiveCap,
  frenzyCost,
  GAME,
  mintsPerMinute,
  parcelCap,
  spawnInterval,
  splitShares,
  VALUE_MODES,
  type ValueMode,
} from '../src/game/rules.ts';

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

  it('issues one card per spawn interval, faster in a frenzy but never under two seconds apart', () => {
    expect([spawnInterval(), mintsPerMinute()]).toEqual([10, 6]);
    expect([spawnInterval(2), mintsPerMinute(2)]).toEqual([5, 12]);
    expect([spawnInterval(5), mintsPerMinute(5)]).toEqual([2, 30]);
    expect(spawnInterval(50)).toBe(2);
  });

  it('uses richer odds for each paid value mode', () => {
    const average = (mode: ValueMode) => {
      let sum = 0;
      for (let roll = 0; roll < cardWeightTotal(mode); roll++) sum += cardValueFor(roll, mode);
      return sum / cardWeightTotal(mode);
    };
    for (const mode of VALUE_MODES) expect(cardWeightTotal(mode)).toBe(1000);
    expect(average('normal')).toBeLessThan(average('extra'));
    expect(average('extra')).toBeLessThan(average('max'));
    expect(average('max')).toBeLessThan(average('obama'));
  });
});

describe('frenzy pricing', () => {
  it('costs one token per extra multiple of the rate per 20 minutes, plus the value tier', () => {
    expect(frenzyCost(2, 20, 'normal')).toBe(1);
    expect(frenzyCost(3, 10, 'normal')).toBe(1);
    expect(frenzyCost(2, 10, 'normal')).toBe(1);
    expect(frenzyCost(5, 180, 'normal')).toBe(36);
    expect(frenzyCost(2, 20, 'extra')).toBe(2);
    expect(frenzyCost(2, 20, 'max')).toBe(3);
    expect(frenzyCost(2, 20, 'obama')).toBe(5);
    expect(frenzyCost(1, 60, 'obama')).toBe(4);
    expect(frenzyCost(1, 60, 'normal')).toBe(0);
  });

  it('multiplies the parcel cap during a frenzy, within the global limit', () => {
    expect(parcelCap(4096, [20], 0, 3)).toBe(45);
    expect(parcelCap(4096, [20], 40, 2)).toBe(80);
    expect(parcelCap(65536, [20], 0, 5)).toBe(GAME.maxParcelCap);
  });
});
