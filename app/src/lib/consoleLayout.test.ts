import { describe, expect, it } from 'vitest';

import {
  adoptLayout,
  layoutFromPanes,
  layoutPanes,
  MIN_SPLIT_RATIO,
  MIN_VISIBLE_WIDTH,
  paneLeaf,
  pruneLayout,
  removePane,
  setSplitRatio,
  splitBounds,
  splitId,
  splitPane,
  tileLayout,
  type ConsoleLayout,
  type SplitBranch,
} from './consoleLayout';

const leaf = paneLeaf('a');

const row = (ratio: number, first: ConsoleLayout, second: ConsoleLayout): SplitBranch => ({
  kind: 'split',
  id: splitId([...layoutPanes(first), ...layoutPanes(second)]),
  direction: 'row',
  ratio,
  first,
  second,
});

describe('splitId', () => {
  it('reads the name of a branch from the terminals it divides', () => {
    expect(splitId(['a', 'b'])).toBe('split:a+b');
    expect(splitId(['a', 'b'])).toBe(splitId(['a', 'b']));
  });
});

describe('layoutPanes', () => {
  it('reads the terminals in the order the branches draw them', () => {
    const layout = row(0.5, leaf, row(0.5, paneLeaf('b'), paneLeaf('c')));
    expect(layoutPanes(layout)).toEqual(['a', 'b', 'c']);
  });

  it('reads a lone terminal', () => {
    expect(layoutPanes(leaf)).toEqual(['a']);
  });
});

describe('splitPane', () => {
  it('splits the terminal it was asked from and leaves the old one in front', () => {
    const next = splitPane(leaf, 'a', 'b', 'row');
    expect(next).toEqual({
      kind: 'split',
      id: 'split:a+b',
      direction: 'row',
      ratio: 0.5,
      first: leaf,
      second: paneLeaf('b'),
    });
    expect(layoutPanes(next)).toEqual(['a', 'b']);
  });

  it('splits a terminal nested in a branch, keeping the branch', () => {
    const layout = row(0.3, paneLeaf('a'), paneLeaf('b'));
    const next = splitPane(layout, 'b', 'c', 'column');
    expect(layoutPanes(next)).toEqual(['a', 'b', 'c']);
    const root = next as SplitBranch;
    expect(root.ratio).toBe(0.3);
    expect(root.second).toMatchObject({ kind: 'split', direction: 'column', id: 'split:b+c' });
  });

  it('answers the same layout when the terminal is not in it', () => {
    expect(splitPane(leaf, 'zzz', 'b', 'row')).toBe(leaf);
  });
});

describe('removePane', () => {
  it('closes the gap with the side that is left', () => {
    expect(removePane(row(0.4, paneLeaf('a'), paneLeaf('b')), 'b')).toEqual(paneLeaf('a'));
  });

  it('keeps the branch when both sides still hold a terminal', () => {
    const layout = row(0.7, paneLeaf('a'), row(0.5, paneLeaf('b'), paneLeaf('c')));
    const next = removePane(layout, 'c') as SplitBranch;
    expect(next.ratio).toBe(0.7);
    expect(next.second).toEqual(paneLeaf('b'));
  });

  it('names a branch after what is left when a terminal is closed', () => {
    const layout = row(0.5, paneLeaf('a'), row(0.5, paneLeaf('b'), paneLeaf('c')));
    const closed = removePane(layout, 'c') as SplitBranch;
    // The name of the branch that held b and c is gone with c, and the branch
    // above it no longer claims a terminal it does not hold.
    expect(closed.id).toBe('split:a+b');
    expect(closed.second).toEqual(paneLeaf('b'));
  });

  it('answers nothing when the last terminal is taken out', () => {
    expect(removePane(leaf, 'a')).toBeNull();
  });
});

describe('pruneLayout', () => {
  it('drops the terminals the list no longer holds and closes their gaps', () => {
    const layout = row(0.5, paneLeaf('a'), row(0.5, paneLeaf('b'), paneLeaf('c')));
    expect(pruneLayout(layout, new Set(['a']))).toEqual(paneLeaf('a'));
    // The branch takes its name from what is left under it, so the name still
    // says which terminals it divides.
    expect(pruneLayout(layout, new Set(['a', 'c']))).toEqual(
      row(0.5, paneLeaf('a'), paneLeaf('c')),
    );
  });

  it('answers nothing when no terminal is left', () => {
    expect(pruneLayout(row(0.5, leaf, paneLeaf('b')), new Set())).toBeNull();
  });
});

describe('setSplitRatio', () => {
  it('moves one branch and leaves the others untouched', () => {
    const other = row(0.5, paneLeaf('c'), paneLeaf('d'));
    const layout: SplitBranch = {
      ...row(0.5, leaf, other),
      id: 'left',
    };
    const moved = setSplitRatio(layout, 'left', 0.25) as SplitBranch;
    expect(moved.ratio).toBe(0.25);
    expect(moved.second).toBe(other);
  });

  it('answers the same layout when the branch is not there', () => {
    const layout = row(0.5, leaf, paneLeaf('b'));
    expect(setSplitRatio(layout, 'nope', 0.2)).toBe(layout);
  });
});

describe('splitBounds', () => {
  it('keeps a tenth of a wide branch on each side', () => {
    expect(splitBounds(1000)).toEqual({ least: MIN_SPLIT_RATIO, most: 0.9 });
  });

  it('keeps a readable width when the branch can afford one', () => {
    const bounds = splitBounds(200);
    expect(bounds.least).toBeCloseTo(MIN_VISIBLE_WIDTH / 200, 6);
    expect(bounds.most).toBeCloseTo(1 - MIN_VISIBLE_WIDTH / 200, 6);
  });

  it('still divides a branch too narrow for the minimum', () => {
    expect(splitBounds(40)).toEqual({ least: 0.45, most: 0.55 });
  });
});

describe('tileLayout', () => {
  const whole = { left: 0, top: 0, right: 0, bottom: 0 };

  it('draws a lone terminal over the whole console', () => {
    const tiling = tileLayout(leaf);
    expect(tiling.panes).toEqual({ a: { x: 0, y: 0, w: 1, h: 1, ...whole } });
    expect(tiling.dividers).toEqual([]);
  });

  it('splits a row in two halves and keeps the gutter out of both', () => {
    const tiling = tileLayout(row(0.5, paneLeaf('a'), paneLeaf('b')));
    expect(tiling.panes.a).toEqual({ x: 0, y: 0, w: 0.5, h: 1, ...whole, right: 2 });
    expect(tiling.panes.b).toEqual({ x: 0.5, y: 0, w: 0.5, h: 1, ...whole, left: 2 });
    expect(tiling.dividers).toHaveLength(1);
    expect(tiling.dividers[0]).toMatchObject({ direction: 'row', x: 0.5, y: 0 });
  });

  it('splits a column, measuring the line on the height', () => {
    const layout = row(0.5, leaf, paneLeaf('b'));
    const stacked: ConsoleLayout = {
      ...layout,
      direction: 'column',
      ratio: 0.25,
    };
    const tiling = tileLayout(stacked);
    expect(tiling.panes.a).toEqual({ x: 0, y: 0, w: 1, h: 0.25, ...whole, bottom: 2 });
    expect(tiling.panes.b).toEqual({ x: 0, y: 0.25, w: 1, h: 0.75, ...whole, top: 2 });
    expect(tiling.dividers[0]).toMatchObject({ direction: 'column', x: 0, y: 0.25 });
  });

  it('divides only the room a nested branch was given', () => {
    const tiling = tileLayout(row(0.5, leaf, row(0.5, paneLeaf('b'), paneLeaf('c'))));
    expect(tiling.panes.b).toEqual({ x: 0.5, y: 0, w: 0.25, h: 1, ...whole, left: 2, right: 2 });
    expect(tiling.panes.c).toEqual({ x: 0.75, y: 0, w: 0.25, h: 1, ...whole, left: 2 });
    expect(tiling.dividers.map((line) => line.x)).toEqual([0.5, 0.75]);
  });

  it('gives a branch to the side that is left when the other is off the page', () => {
    const tiling = tileLayout(row(0.5, leaf, paneLeaf('b')), (id) => id === 'a');
    expect(tiling.panes).toEqual({ a: { x: 0, y: 0, w: 1, h: 1, ...whole } });
    expect(tiling.dividers).toEqual([]);
  });

  it('draws nothing when no terminal of a branch is on the page', () => {
    const tiling = tileLayout(row(0.5, leaf, paneLeaf('b')), () => false);
    expect(tiling.panes).toEqual({});
    expect(tiling.dividers).toEqual([]);
  });
});

describe('adoptLayout', () => {
  it('keeps a layout that still holds every terminal', () => {
    const layout = row(0.4, paneLeaf('a'), paneLeaf('b'));
    expect(adoptLayout(layout, ['a', 'b'])).toBe(layout);
  });

  it('closes a terminal the list has let go of', () => {
    const layout = row(0.4, paneLeaf('a'), paneLeaf('b'));
    expect(adoptLayout(layout, ['a'])).toEqual(paneLeaf('a'));
  });

  it('deals out a console with no layout of its own', () => {
    expect(layoutPanes(adoptLayout(undefined, ['a', 'b', 'c']))).toEqual(['a', 'b', 'c']);
  });

  it('deals the whole list again when the layout has lost a terminal', () => {
    const layout = row(0.4, paneLeaf('a'), paneLeaf('b'));
    expect(layoutPanes(adoptLayout(layout, ['a', 'c']))).toEqual(['a', 'c']);
  });
});

describe('layoutFromPanes', () => {
  it('deals a list into rows that keep every terminal', () => {
    const layout = layoutFromPanes(['a', 'b', 'c'], undefined);
    expect(layoutPanes(layout)).toEqual(['a', 'b', 'c']);
    const root = layout as SplitBranch;
    expect(root.direction).toBe('row');
    // Three terminals: the left side takes two of them, so two thirds of the row.
    expect(root.ratio).toBeCloseTo(2 / 3, 6);
  });

  it('follows the weights it is given', () => {
    const layout = layoutFromPanes(['a', 'b'], [300, 100]) as SplitBranch;
    expect(layout.ratio).toBeCloseTo(0.75, 6);
  });

  it('falls back to even rows for weights that cannot describe a width', () => {
    const layout = layoutFromPanes(['a', 'b'], [0, Number.NaN]) as SplitBranch;
    expect(layout.ratio).toBe(0.5);
  });

  it('answers a lone terminal when there is one or none', () => {
    expect(layoutFromPanes(['a'], undefined)).toEqual(paneLeaf('a'));
    expect(layoutFromPanes([], undefined)).toEqual(paneLeaf(''));
  });
});
