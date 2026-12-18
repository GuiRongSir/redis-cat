import { describe, expect, it } from 'vitest';

import { ICON_BOX, fitWithin } from './iconImage';

describe('fitWithin', () => {
  it('keeps a square picture at the box size', () => {
    expect(fitWithin(512, 512)).toEqual({ width: ICON_BOX, height: ICON_BOX });
  });

  it('scales the long side down and keeps the picture’s shape', () => {
    expect(fitWithin(400, 200)).toEqual({ width: ICON_BOX, height: ICON_BOX / 2 });
  });

  it('never scales a small picture up', () => {
    expect(fitWithin(20, 10)).toEqual({ width: 20, height: 10 });
  });

  it('falls back to the box when the picture reports no size', () => {
    expect(fitWithin(0, 0)).toEqual({ width: ICON_BOX, height: ICON_BOX });
  });
});
