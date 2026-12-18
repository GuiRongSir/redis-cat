import { describe, expect, it } from 'vitest';

import { computeTailWindow, computeWindow } from './useVirtualRows';

const base = { rowHeight: 28, overscan: 5 };

describe('computeWindow', () => {
  it('returns an empty window for an empty list', () => {
    expect(computeWindow({ ...base, count: 0, scrollTop: 0, viewport: 300 })).toEqual({
      startIndex: 0,
      endIndex: 0,
      padTop: 0,
      padBottom: 0,
    });
  });

  it('windows the top of the list, keeping the tail as bottom padding', () => {
    // 600px viewport / 28px = 22 rows visible; +5 overscan below, none above.
    const win = computeWindow({ ...base, count: 1000, scrollTop: 0, viewport: 600 });
    expect(win.startIndex).toBe(0);
    expect(win.padTop).toBe(0);
    expect(win.endIndex).toBeLessThanOrEqual(1000);
    expect(win.endIndex).toBeGreaterThan(20);
    expect(win.padBottom).toBe((1000 - win.endIndex) * 28);
  });

  it('slides the window with the scroll offset and adds top padding', () => {
    const win = computeWindow({ ...base, count: 1000, scrollTop: 2800, viewport: 560 });
    // first visible row = 2800 / 28 = 100; overscan pulls the start back to 95.
    expect(win.startIndex).toBe(95);
    expect(win.padTop).toBe(95 * 28);
    // Visible rows = 560 / 28 = 20, so the end is ~ 100 + 20 + 5 overscan.
    expect(win.endIndex).toBe(125);
    expect(win.padBottom).toBe((1000 - 125) * 28);
  });

  it('clamps to the row count at the end of the list', () => {
    const win = computeWindow({ ...base, count: 30, scrollTop: 900, viewport: 560 });
    expect(win.startIndex).toBeGreaterThanOrEqual(0);
    expect(win.endIndex).toBe(30);
    expect(win.padBottom).toBe(0);
  });

  it('treats a zero viewport as a head slice so the first paint is never empty', () => {
    const win = computeWindow({ ...base, count: 100, scrollTop: 0, viewport: 0 });
    expect(win.startIndex).toBe(0);
    expect(win.endIndex).toBe(10); // viewRows defaults to overscan, plus the overscan tail
  });

  it('pads to keep the scrollbar proportional to the full row count', () => {
    const total = 500;
    const win = computeWindow({ ...base, count: total, scrollTop: 5000, viewport: 400 });
    // Rendered slice plus both pads always sums to the full content height.
    expect(win.padTop + (win.endIndex - win.startIndex) * 28 + win.padBottom).toBe(total * 28);
  });

  it('bounds a 100k-row keyspace to one viewport worth of rows', () => {
    // The migration must not regress the large-keyspace fix: whatever the scroll
    // offset, the rendered slice stays proportional to the viewport, never to the
    // key count. This is the invariant that keeps a 100k-key database scrolling.
    const count = 100_000;
    const viewport = 800;
    const overscan = 10;
    const bound = Math.ceil(viewport / 28) + overscan * 2;
    const offsets = [0, 28 * 1234, 28 * 50_000, 28 * (count - 1) - viewport];
    for (const scrollTop of offsets) {
      const win = computeWindow({ rowHeight: 28, overscan, count, scrollTop, viewport });
      expect(win.endIndex - win.startIndex).toBeLessThanOrEqual(bound);
      expect(win.startIndex).toBeGreaterThanOrEqual(0);
      expect(win.endIndex).toBeLessThanOrEqual(count);
      // Slice plus both pads always adds up to the full content height.
      expect(win.padTop + (win.endIndex - win.startIndex) * 28 + win.padBottom).toBe(count * 28);
    }
  });
});

describe('computeTailWindow', () => {
  it('returns an empty window for an empty list', () => {
    expect(computeTailWindow({ ...base, count: 0, viewport: 300 })).toEqual({
      startIndex: 0,
      endIndex: 0,
      padTop: 0,
      padBottom: 0,
    });
  });

  it('keeps the slice on the tail with nothing below it', () => {
    // 560 / 28 = 20 rows on screen, plus the overscan above the tail.
    const win = computeTailWindow({ ...base, count: 1000, viewport: 560 });
    expect(win.endIndex).toBe(1000);
    expect(win.startIndex).toBe(1000 - 20 - 5);
    expect(win.padTop).toBe(win.startIndex * 28);
    expect(win.padBottom).toBe(0);
  });

  it('renders a short list whole instead of pushing it up under itself', () => {
    const win = computeTailWindow({ ...base, count: 8, viewport: 560 });
    expect(win.startIndex).toBe(0);
    expect(win.endIndex).toBe(8);
    expect(win.padTop).toBe(0);
  });

  it('falls back to the overscan tail before the viewport is measured', () => {
    const win = computeTailWindow({ ...base, count: 100, viewport: 0 });
    expect(win.endIndex).toBe(100);
    expect(win.startIndex).toBe(100 - 5 - 5);
  });
});
