import { beforeEach, describe, expect, it } from 'vitest';

import {
  clampLimit,
  dropFeedLimit,
  readClampedLimits,
  readFeedLimits,
  saveFeedLimit,
} from './feedLimits';

const STORE_KEY = 'rediscat.monitor.limits';

describe('a typed figure', () => {
  it('lands inside the bounds it was typed against', () => {
    expect(clampLimit(12_000, 100_000, 500)).toBe(12_000);
    expect(clampLimit(0, 100_000, 500)).toBe(1);
    expect(clampLimit(-4, 100_000, 500)).toBe(1);
    expect(clampLimit(500_000, 100_000, 500)).toBe(100_000);
    expect(clampLimit(2.7, 100_000, 500)).toBe(2);
  });

  it('reads nonsense as the page default rather than as a row count', () => {
    expect(clampLimit(Number.NaN, 100_000, 500)).toBe(500);
    expect(clampLimit(Number.POSITIVE_INFINITY, 100_000, 500)).toBe(500);
  });
});

describe('the remembered figures', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('reads back what was written, one figure per connection', () => {
    saveFeedLimit(STORE_KEY, 'a', 2_000);
    saveFeedLimit(STORE_KEY, 'b', 10);
    expect(readFeedLimits(STORE_KEY)).toEqual({ a: 2_000, b: 10 });
  });

  it('keeps the other connections when one is forgotten', () => {
    saveFeedLimit(STORE_KEY, 'a', 2_000);
    saveFeedLimit(STORE_KEY, 'b', 10);
    dropFeedLimit(STORE_KEY, 'a');
    expect(Object.keys(readFeedLimits(STORE_KEY))).toEqual(['b']);
  });

  it('drops a stored value that is not a positive whole number', () => {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({ a: 0, b: -2, c: 'many', d: null, e: 3.5, f: 12 }),
    );
    expect(readFeedLimits(STORE_KEY)).toEqual({ e: 3, f: 12 });
  });

  it('holds a figure written by another build to this one\'s ceiling', () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ a: 500_000, b: 12_000 }));
    expect(readClampedLimits(STORE_KEY, 100_000)).toEqual({ a: 100_000, b: 12_000 });
  });

  it('reads a corrupt store as no figures at all', () => {
    localStorage.setItem(STORE_KEY, '{not json');
    expect(readClampedLimits(STORE_KEY, 100_000)).toEqual({});
  });

  it('survives storage that refuses to write', () => {
    const setItem = localStorage.setItem;
    localStorage.setItem = () => {
      throw new Error('quota');
    };
    try {
      expect(() => saveFeedLimit(STORE_KEY, 'a', 10)).not.toThrow();
    } finally {
      localStorage.setItem = setItem;
    }
  });
});