import { describe, expect, it } from 'vitest';

import { BATCH_LIMITS, chunkBySize, nameBytes } from './chunks';

const limits = { items: 3, bytes: 100 };

describe('chunkBySize', () => {
  it('holds a slice to the item bound', () => {
    const slices = [...chunkBySize(['a', 'b', 'c', 'd', 'e', 'f', 'g'], nameBytes, limits)];
    expect(slices.map((slice) => slice.length)).toEqual([3, 3, 1]);
  });

  it('cuts a slice before the byte budget is passed', () => {
    const keys = ['a', 'b', 'c', 'd'].map((seed) => seed.repeat(40));
    // Each name costs 43 bytes, so the third would take the slice past 100.
    const slices = [...chunkBySize(keys, nameBytes, { items: 10, bytes: 100 })];
    expect(slices.map((slice) => slice.length)).toEqual([2, 2]);
  });

  it('gives a name larger than the whole budget a slice of its own', () => {
    const slices = [...chunkBySize(['x'.repeat(BATCH_LIMITS.bytes), 'a'], nameBytes)];
    expect(slices.map((slice) => slice.length)).toEqual([1, 1]);
  });

  it('yields nothing for an empty selection', () => {
    expect([...chunkBySize([], nameBytes)]).toEqual([]);
  });
});
