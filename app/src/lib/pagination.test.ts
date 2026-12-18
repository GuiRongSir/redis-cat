import { describe, expect, it } from 'vitest';

import { parseJumpPage } from './pagination';

describe('parseJumpPage', () => {
  it('accepts an in-range page', () => {
    expect(parseJumpPage('3', 100, 1)).toBe(3);
  });

  it('trims surrounding whitespace', () => {
    expect(parseJumpPage('  7  ', 100, 1)).toBe(7);
  });

  it('clamps a page past the end to the last page', () => {
    expect(parseJumpPage('1000', 100, 1)).toBe(100);
  });

  it('clamps zero and negatives to the first page', () => {
    expect(parseJumpPage('0', 100, 5)).toBe(1);
    expect(parseJumpPage('-4', 100, 5)).toBe(1);
  });

  it('keeps the current page for non-numeric input', () => {
    expect(parseJumpPage('', 100, 6)).toBe(6);
    expect(parseJumpPage('abc', 100, 6)).toBe(6);
  });

  it('reads the leading integer of a decimal', () => {
    expect(parseJumpPage('3.9', 100, 1)).toBe(3);
  });

  it('handles a single-page source', () => {
    expect(parseJumpPage('9', 1, 1)).toBe(1);
  });
});
