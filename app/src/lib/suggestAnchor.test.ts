import { describe, expect, it } from 'vitest';

import { placeSuggestPopup } from './suggestAnchor';

const VIEWPORT = { width: 1200, height: 900 };

describe('placeSuggestPopup', () => {
  it('opens upward, hugging the prompt, when the prompt sits on the bottom edge', () => {
    const style = placeSuggestPopup({ top: 820, bottom: 880, left: 300, width: 800 }, VIEWPORT);

    expect(style.top).toBeUndefined();
    // `bottom` counts from the viewport's bottom edge, so this is the value that
    // puts the popup's own bottom 6px above the prompt's top edge.
    expect(style.bottom).toBe(VIEWPORT.height - 820 + 6);
    expect(VIEWPORT.height - (style.bottom as number)).toBe(814);
  });

  it('opens downward when the prompt sits near the top', () => {
    const style = placeSuggestPopup({ top: 120, bottom: 160, left: 300, width: 800 }, VIEWPORT);

    expect(style.bottom).toBeUndefined();
    expect(style.top).toBe(166);
  });

  it('clamps the height to the room on the chosen side', () => {
    const cramped = placeSuggestPopup({ top: 250, bottom: 290, left: 40, width: 400 }, { width: 1200, height: 300 });

    // Only 232px of room above (300 - 250 - 6 - 12), so the popup scrolls
    // inside that instead of claiming its preferred 264px.
    expect(cramped.maxHeight).toBe(232);
  });

  it('never grows past the preferred height even when there is plenty of room', () => {
    const style = placeSuggestPopup({ top: 800, bottom: 860, left: 40, width: 400 }, { width: 1200, height: 2400 });

    expect(style.maxHeight).toBe(264);
  });

  it('keeps the popup inside the window on narrow viewports', () => {
    const style = placeSuggestPopup({ top: 200, bottom: 240, left: 4, width: 100 }, { width: 250, height: 400 });

    // Never left of the 12px margin, never narrower than 240, but never wider
    // than what the viewport actually leaves either.
    expect(style.left).toBe(12);
    expect(style.width).toBe(226);
  });
});
