/** How far the bubble stays from every edge of the window. */
const PAD = 8;
/** Air between the anchor and the bubble. */
const GAP = 6;

export type BubbleAnchor = {
  top: number;
  bottom: number;
  left: number;
  width: number;
};

/** The size the bubble actually took, after wrapping to its own line budget. */
export type BubbleSize = {
  width: number;
  height: number;
};

export type BubbleViewport = {
  width: number;
  height: number;
};

export type BubblePlacement = {
  left: number;
  top: number;
  /** Which side of the anchor the bubble landed on. */
  below: boolean;
};

/**
 * Place a measured bubble against its anchor: centred on it horizontally, above
 * it by default, flipping below when the top edge is too close.
 *
 * A long label is the reason this is a function rather than two lines of
 * arithmetic: the bubble wraps to a taller box instead of growing wider past the
 * window, and the height that buys back has to be paid on the way out — both
 * axes are clamped last, so a bubble taller than the window parks at the top pad
 * instead of being pushed off the bottom of the screen by its own flip.
 */
export function placeBubble(
  anchor: BubbleAnchor,
  size: BubbleSize,
  viewport: BubbleViewport,
): BubblePlacement {
  const maxLeft = Math.max(PAD, viewport.width - size.width - PAD);
  const left = Math.min(Math.max(anchor.left + anchor.width / 2 - size.width / 2, PAD), maxLeft);
  const below = anchor.top - size.height - GAP < PAD;
  const maxTop = Math.max(PAD, viewport.height - size.height - PAD);
  const top = Math.min(below ? anchor.bottom + GAP : anchor.top - size.height - GAP, maxTop);
  return { left, top, below };
}
