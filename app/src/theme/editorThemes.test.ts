import { describe, expect, it, vi } from 'vitest';

import {
  EDITOR_THEMES,
  editorThemeBase,
  editorThemeName,
  editorThemeSwatch,
  registerEditorThemes,
} from './editorThemes';

/**
 * The palettes are vendored JSON, so nothing in the type system stops a missing
 * file, a duplicate id, or a colour that is not a colour. These three checks are
 * what the settings picker relies on: one name per choice, a swatch for each,
 * and `auto` deferring to the window.
 */
describe('editor themes', () => {
  const defineTheme = vi.fn();
  registerEditorThemes({
    editor: { defineTheme },
  } as unknown as Parameters<typeof registerEditorThemes>[0]);

  it('registers one palette for every choice but auto', () => {
    const names = defineTheme.mock.calls.map(([name]) => name as string);
    expect(names).toHaveLength(EDITOR_THEMES.length - 1);
    expect(new Set(names).size).toBe(names.length);
  });

  it('names each choice, and lets auto follow the window', () => {
    for (const { id } of EDITOR_THEMES) {
      if (id === 'auto') {
        expect(editorThemeName(id, 'dark')).toBe('vs-dark');
        expect(editorThemeName(id, 'light')).toBe('vs');
        continue;
      }
      expect(editorThemeName(id, 'dark')).toBe(editorThemeName(id, 'light'));
      expect(editorThemeName(id, 'dark')).not.toBe('vs');
    }
  });

  it('gives every choice a background to show as its swatch', () => {
    for (const { id } of EDITOR_THEMES) {
      expect(editorThemeSwatch(id, 'dark'), id).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it('sorts every palette into the dark or the light group', () => {
    const sides = EDITOR_THEMES.filter(({ id }) => id !== 'auto').map(({ id }) => editorThemeBase(id));
    expect(sides).not.toContain(null);
    expect(new Set(sides).size).toBe(2);
  });
});
