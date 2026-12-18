/// How one branch divides its room. A row puts the two sides beside each
/// other, a column stacks them.
export type SplitDirection = 'row' | 'column';

/// One terminal: the leaf of the layout.
export interface PaneLeaf {
  kind: 'pane';
  id: string;
}

/// Two layouts side by side or one above the other, with the share the first
/// side takes. Splits nest, so a console can be divided in both directions.
export interface SplitBranch {
  kind: 'split';
  id: string;
  direction: SplitDirection;
  /** The share of the branch the first side takes, between 0 and 1. */
  ratio: number;
  first: ConsoleLayout;
  second: ConsoleLayout;
}

export type ConsoleLayout = PaneLeaf | SplitBranch;

/// The share each side of a branch keeps, so a terminal can never be dragged
/// into the edge and left there. It is measured on the branch rather than on the
/// page, which is what makes nesting safe: every division keeps its own tenths.
export const MIN_SPLIT_RATIO = 0.1;

/// The narrowest a pane should be drawn, in pixels. A branch wide enough to
/// afford it keeps this much on both sides instead of a mere tenth.
export const MIN_VISIBLE_WIDTH = 48;

/// The room a divider takes out of a branch: the gutter between the two sides.
export const SPLITTER_SIZE = 4;

export function paneLeaf(id: string): PaneLeaf {
  return { kind: 'pane', id };
}

/**
 * The name of the branch that divides a set of terminals. It is read from the
 * terminals rather than counted, so the same console always words its branches
 * the same way — a layout rebuilt from a list and the layout the store keeps
 * meet on one name for the line between them. Every branch is named again as
 * the terminals under it change, so no two branches can ever share a name, even
 * after a terminal is closed and another added in its place.
 */
export function splitId(paneIds: string[]): string {
  return `split:${paneIds.join('+')}`;
}

/** The name a branch takes from the two sides it holds. */
function nameOf(first: ConsoleLayout, second: ConsoleLayout): string {
  return splitId([...layoutPanes(first), ...layoutPanes(second)]);
}

/** Every terminal in the layout, in the order the branches draw them. */
export function layoutPanes(layout: ConsoleLayout): string[] {
  if (layout.kind === 'pane') {
    return [layout.id];
  }
  return [...layoutPanes(layout.first), ...layoutPanes(layout.second)];
}

/**
 * Split one terminal in two, the way an editor splits a pane: the terminal the
 * reader asked from keeps its place as the first side, and the new one takes
 * the far side at half the room.
 */
export function splitPane(
  layout: ConsoleLayout,
  targetId: string,
  newId: string,
  direction: SplitDirection,
): ConsoleLayout {
  if (layout.kind === 'pane') {
    if (layout.id !== targetId) {
      return layout;
    }
    return {
      kind: 'split',
      id: splitId([layout.id, newId]),
      direction,
      ratio: 0.5,
      first: layout,
      second: paneLeaf(newId),
    };
  }
  const first = splitPane(layout.first, targetId, newId, direction);
  const second = splitPane(layout.second, targetId, newId, direction);
  if (first === layout.first && second === layout.second) {
    return layout;
  }
  return { ...layout, id: nameOf(first, second), first, second };
}

/**
 * Take one terminal out. Its branch closes into the side that is left, which
 * keeps the room it had: the row closes the gap rather than dealing the width
 * out again, so closing a narrow terminal never moves the others.
 */
export function removePane(layout: ConsoleLayout, targetId: string): ConsoleLayout | null {
  if (layout.kind === 'pane') {
    return layout.id === targetId ? null : layout;
  }
  const first = removePane(layout.first, targetId);
  const second = removePane(layout.second, targetId);
  if (!first) {
    return second;
  }
  if (!second) {
    return first;
  }
  if (first === layout.first && second === layout.second) {
    return layout;
  }
  return { ...layout, id: nameOf(first, second), first, second };
}

/**
 * Drop the terminals a row no longer holds — a pane closed while the layout was
 * not told, a stored layout older than the list beside it.
 */
export function pruneLayout(layout: ConsoleLayout, keep: Set<string>): ConsoleLayout | null {
  if (layout.kind === 'pane') {
    return keep.has(layout.id) ? layout : null;
  }
  const first = pruneLayout(layout.first, keep);
  const second = pruneLayout(layout.second, keep);
  if (!first) {
    return second;
  }
  if (!second) {
    return first;
  }
  if (first === layout.first && second === layout.second) {
    return layout;
  }
  return { ...layout, id: nameOf(first, second), first, second };
}

/** Move the line of one branch. Other branches keep the room they were given. */
export function setSplitRatio(
  layout: ConsoleLayout,
  branchId: string,
  ratio: number,
): ConsoleLayout {
  if (layout.kind === 'pane') {
    return layout;
  }
  if (layout.id === branchId) {
    return { ...layout, ratio };
  }
  const first = setSplitRatio(layout.first, branchId, ratio);
  const second = setSplitRatio(layout.second, branchId, ratio);
  if (first === layout.first && second === layout.second) {
    return layout;
  }
  return { ...layout, first, second };
}

/** Where the line of a branch may stand, given the room that branch has. */
export function splitBounds(room: number): { least: number; most: number } {
  // A tenth of the branch, or a readable width when the branch is wide enough
  // to afford one. Half the branch is the ceiling, so a branch too narrow for
  // either side to reach the minimum still divides itself in two.
  const edge = Math.min(0.45, Math.max(MIN_SPLIT_RATIO, MIN_VISIBLE_WIDTH / Math.max(room, 1)));
  return { least: edge, most: 1 - edge };
}

/**
 * A layout for terminals that have none: the list dealt into a balanced tree of
 * rows, so a console restored from an older session keeps every terminal and
 * divides its width as evenly as the weights allow.
 */
export function layoutFromPanes(
  ids: string[],
  weights: number[] | undefined,
): ConsoleLayout {
  if (ids.length === 0) {
    return paneLeaf('');
  }
  if (ids.length === 1) {
    return paneLeaf(ids[0]);
  }
  const half = Math.ceil(ids.length / 2);
  const room = (from: number, to: number) => {
    let total = 0;
    for (let at = from; at < to; at += 1) {
      const weight = weights?.[at];
      total += weight !== undefined && Number.isFinite(weight) && weight > 0 ? weight : 1;
    }
    return total;
  };
  const leftRoom = room(0, half);
  const rightRoom = room(half, ids.length);
  const ratio = leftRoom / (leftRoom + rightRoom);
  return {
    kind: 'split',
    id: splitId(ids),
    direction: 'row',
    ratio: Math.min(1 - MIN_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio)),
    first: layoutFromPanes(ids.slice(0, half), weights?.slice(0, half)),
    second: layoutFromPanes(ids.slice(half), weights?.slice(half)),
  };
}

/**
 * The layout a console is drawn from. A stored layout is trusted only while it
 * still holds exactly the terminals the list holds: one closed behind its back
 * is taken out, and one the layout has lost is given room again. A console
 * with no usable layout deals its terminals into a row of rows, so every one
 * of them reaches the page.
 */
export function adoptLayout(
  stored: ConsoleLayout | undefined,
  paneIds: string[],
): ConsoleLayout {
  if (stored) {
    const kept = pruneLayout(stored, new Set(paneIds));
    const drawn = kept ? layoutPanes(kept) : [];
    if (kept && drawn.length === paneIds.length && paneIds.every((id) => drawn.includes(id))) {
      return kept;
    }
  }
  return layoutFromPanes(paneIds, undefined);
}

/// Where one terminal is drawn: the share of the console it holds, and the
/// pixels its gutters keep clear inside that share.
export interface ConsoleBox {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Pixels held back on each edge for the line of a branch beside it. */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/// The line between the two sides of a branch, and the room it divides.
export interface ConsoleDivider {
  id: string;
  direction: SplitDirection;
  ratio: number;
  /** Where the line stands: its column for a row, its row for a column. */
  x: number;
  y: number;
  room: ConsoleBox;
}

export interface ConsoleTiling {
  /** One box per terminal on the page; a terminal left off has none. */
  panes: Record<string, ConsoleBox>;
  dividers: ConsoleDivider[];
}

/// The whole console, before any branch divides it.
const WHOLE: ConsoleBox = { x: 0, y: 0, w: 1, h: 1, left: 0, top: 0, right: 0, bottom: 0 };

/**
 * Where every terminal of a layout is drawn. The shares are read from the tree
 * rather than measured on the page, so a console keeps its shape as it is
 * resized, and the gutter a branch keeps comes out of its own room: a nested
 * branch divides what its side was given, never the console.
 *
 * A branch with one side off the page hands that side's room to the other, and
 * a branch with neither draws nothing — which is how the single view, and the
 * eye that settles a terminal away, leave the terminals that remain whole.
 */
export function tileLayout(
  layout: ConsoleLayout,
  shown: (id: string) => boolean = () => true,
): ConsoleTiling {
  const tiling: ConsoleTiling = { panes: {}, dividers: [] };
  const half = SPLITTER_SIZE / 2;
  const draws = (node: ConsoleLayout): boolean =>
    node.kind === 'pane' ? shown(node.id) : draws(node.first) || draws(node.second);
  const walk = (node: ConsoleLayout, box: ConsoleBox): void => {
    if (node.kind === 'pane') {
      if (shown(node.id)) {
        tiling.panes[node.id] = box;
      }
      return;
    }
    const first = draws(node.first);
    const second = draws(node.second);
    if (!first && !second) {
      return;
    }
    // A side the reader has settled away leaves its room to the one beside it,
    // and the line goes with it: one terminal fills what the branch was given.
    if (!first || !second) {
      walk(first ? node.first : node.second, box);
      return;
    }
    const ratio = Number.isFinite(node.ratio) ? Math.min(1, Math.max(0, node.ratio)) : 0.5;
    if (node.direction === 'row') {
      const boundary = box.w * ratio;
      tiling.dividers.push({
        id: node.id,
        direction: 'row',
        ratio,
        x: box.x + boundary,
        y: box.y,
        room: box,
      });
      walk(node.first, { ...box, w: boundary, right: half });
      walk(node.second, { ...box, x: box.x + boundary, w: box.w - boundary, left: half });
      return;
    }
    const boundary = box.h * ratio;
    tiling.dividers.push({
      id: node.id,
      direction: 'column',
      ratio,
      x: box.x,
      y: box.y + boundary,
      room: box,
    });
    walk(node.first, { ...box, h: boundary, bottom: half });
    walk(node.second, { ...box, y: box.y + boundary, h: box.h - boundary, top: half });
  };
  walk(layout, WHOLE);
  return tiling;
}
