import type { CSSProperties } from 'react';

/** Preferred popup height; it scrolls internally once the room is smaller. */
const DESIRED_HEIGHT = 264;
/** Below this much room, dropping down stops counting as "spacious". */
const COMFORTABLE = 140;
const GAP = 6;
const MARGIN = 12;
const MIN_WIDTH = 240;

export type SuggestAnchor = {
  top: number;
  bottom: number;
  left: number;
  width: number;
};

export type SuggestViewport = {
  width: number;
  height: number;
};

/**
 * Place the fixed completion popup against the prompt's own box.
 *
 * The prompt normally sits on the console's bottom edge, so the popup usually
 * opens upward. `bottom` is measured from the viewport's bottom edge, which is
 * why the upward case is `height - anchor.top + gap` and not `anchor.top - gap`:
 * the latter is off by a whole viewport height for anything below mid-screen and
 * parks the popup against the window's top edge.
 */
export function placeSuggestPopup(anchor: SuggestAnchor, viewport: SuggestViewport): CSSProperties {
  const spaceBelow = viewport.height - anchor.bottom - GAP - MARGIN;
  const spaceAbove = anchor.top - GAP - MARGIN;
  const openBelow = spaceBelow >= Math.min(DESIRED_HEIGHT, COMFORTABLE) || spaceBelow >= spaceAbove;
  const room = Math.max(0, openBelow ? spaceBelow : spaceAbove);
  const left = Math.max(MARGIN, anchor.left);
  const width = Math.min(Math.max(anchor.width, MIN_WIDTH), Math.max(0, viewport.width - left - MARGIN));
  const base: CSSProperties = {
    position: 'fixed',
    left,
    width,
    maxHeight: Math.min(DESIRED_HEIGHT, room),
    overflowY: 'auto',
  };
  return openBelow ? { ...base, top: anchor.bottom + GAP } : { ...base, bottom: viewport.height - anchor.top + GAP };
}
