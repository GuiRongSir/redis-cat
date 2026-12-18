import { describe, expect, it } from 'vitest';

import { absoluteIndex, rowsToPaint, stepRowIndex } from './tableWindow';

describe('a hit inside the window', () => {
  it('is read back as a place in the whole list', () => {
    expect(absoluteIndex(0, 0)).toBe(0);
    expect(absoluteIndex(4_000, 7)).toBe(4_007);
  });

  it('leaves a miss alone', () => {
    expect(absoluteIndex(4_000, -1)).toBe(-1);
    expect(absoluteIndex(0, -1)).toBe(-1);
  });
});

describe('stepping a row at a time', () => {
  it('starts at the first row with nothing selected', () => {
    expect(stepRowIndex(-1, 1, 10)).toBe(0);
    expect(stepRowIndex(-1, -1, 10)).toBe(0);
  });

  it('walks one row either way', () => {
    expect(stepRowIndex(3, 1, 10)).toBe(4);
    expect(stepRowIndex(3, -1, 10)).toBe(2);
  });

  it('goes nowhere past either end', () => {
    expect(stepRowIndex(0, -1, 10)).toBe(-1);
    expect(stepRowIndex(9, 1, 10)).toBe(-1);
  });

  it('goes nowhere without rows', () => {
    expect(stepRowIndex(-1, 1, 0)).toBe(-1);
    expect(stepRowIndex(0, -1, 0)).toBe(-1);
  });
});

describe('the rows a grid paints', () => {
  const window = { startIndex: 4, endIndex: 9 };
  const model = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];

  it('draws every row of a grid with no window', () => {
    expect(rowsToPaint(model, window, false)).toBe(model);
  });

  it('draws the window of a grid that trims its own model', () => {
    expect(rowsToPaint(model, window, true)).toEqual(['e', 'f', 'g', 'h', 'i']);
  });

  it('draws a window that runs past the model without padding it', () => {
    expect(rowsToPaint(['a', 'b'], { startIndex: 0, endIndex: 20 }, true)).toEqual(['a', 'b']);
  });
});
