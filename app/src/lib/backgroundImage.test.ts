import { describe, expect, it } from 'vitest';

import { isBackgroundImage } from './backgroundImage';

describe('isBackgroundImage', () => {
  it('accepts only flattened image data urls', () => {
    expect(isBackgroundImage('data:image/jpeg;base64,/9j/4AAQ==')).toBe(true);
    expect(isBackgroundImage('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
  });

  it('rejects file paths and non-image data urls', () => {
    expect(isBackgroundImage(null)).toBe(false);
    expect(isBackgroundImage('')).toBe(false);
    expect(isBackgroundImage('/Users/me/wallpaper.png')).toBe(false);
    expect(isBackgroundImage('data:text/plain;base64,aGk=')).toBe(false);
    expect(isBackgroundImage('https://example.com/wallpaper.jpg')).toBe(false);
  });
});
