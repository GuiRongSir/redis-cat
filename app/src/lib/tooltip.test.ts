import { describe, expect, it } from 'vitest';

import { placeBubble } from './tooltip';

const VIEWPORT = { width: 1200, height: 800 };
/** A 26px control mid-screen: the shape every icon in a toolbar has. */
const ANCHOR = { top: 400, bottom: 426, left: 500, width: 26 };
const BUBBLE = { width: 200, height: 32 };

describe('placeBubble', () => {
  it('centres the bubble on the anchor and hangs it above the gap', () => {
    const { left, top, below } = placeBubble(ANCHOR, BUBBLE, VIEWPORT);

    expect(left).toBe(500 + 26 / 2 - 200 / 2);
    expect(top).toBe(400 - 32 - 6);
    expect(below).toBe(false);
  });

  it('slides a bubble whose anchor sits on the right edge back inside the window', () => {
    const { left } = placeBubble({ top: 400, bottom: 426, left: 1150, width: 24 }, BUBBLE, VIEWPORT);

    // Centred it would start at 1062 and end 14px past the window; the most it
    // may claim is the viewport minus its own width and the pad.
    expect(left).toBe(992);
    expect(left + BUBBLE.width).toBeLessThanOrEqual(VIEWPORT.width - 8);
  });

  it('flips below an anchor that has no room above it', () => {
    const { top, below } = placeBubble({ top: 20, bottom: 46, left: 500, width: 26 }, BUBBLE, VIEWPORT);

    expect(below).toBe(true);
    expect(top).toBe(46 + 6);
  });

  it('keeps a bubble that fits on neither side inside the window', () => {
    // A long description wrapped to nearly the height of the window: there is no
    // room above the anchor and none below it either, so the flip alone would
    // park it past the bottom edge. The clamp pulls it back to the last position
    // that keeps its own bottom inside.
    const tall = { width: 300, height: 700 };
    const { top, below } = placeBubble({ top: 400, bottom: 426, left: 500, width: 26 }, tall, VIEWPORT);

    expect(below).toBe(true);
    expect(top).toBe(92);
    expect(top + tall.height).toBeLessThanOrEqual(VIEWPORT.height - 8);
  });

  it('parks at the pad when the bubble is bigger than the window', () => {
    const huge = { width: 1600, height: 1400 };
    const { left, top } = placeBubble(ANCHOR, huge, VIEWPORT);

    // Never a negative offset: the box is clipped on both sides equally rather
    // than driven off one edge.
    expect(left).toBe(8);
    expect(top).toBe(8);
  });
});
