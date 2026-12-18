import { describe, expect, it } from 'vitest';

import {
  comboConflicts,
  comboFromEvent,
  DEFAULT_SHORTCUTS,
  eventMatchesCombo,
  formatCombo,
  parseShortcutMap,
} from './shortcuts';

function event(key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) {
  return {
    key,
    metaKey: mods.metaKey ?? false,
    ctrlKey: mods.ctrlKey ?? false,
    shiftKey: mods.shiftKey ?? false,
    altKey: mods.altKey ?? false,
  };
}

describe('comboFromEvent', () => {
  it('normalises Cmd and Ctrl to mod', () => {
    expect(comboFromEvent(event('K', { metaKey: true }))).toBe('mod+k');
    expect(comboFromEvent(event('k', { ctrlKey: true }))).toBe('mod+k');
  });

  it('includes shift and alt in a stable order', () => {
    expect(comboFromEvent(event('N', { ctrlKey: true, shiftKey: true }))).toBe('mod+shift+n');
  });

  it('rejects bare modifiers and non-action keys', () => {
    expect(comboFromEvent(event('Shift', { shiftKey: true }))).toBeNull();
    expect(comboFromEvent(event('Tab'))).toBeNull();
  });
});

describe('eventMatchesCombo', () => {
  it('matches the default palette binding on either platform', () => {
    expect(eventMatchesCombo(event('k', { metaKey: true }), DEFAULT_SHORTCUTS.commandPalette)).toBe(true);
    expect(eventMatchesCombo(event('K', { ctrlKey: true }), DEFAULT_SHORTCUTS.commandPalette)).toBe(true);
  });

  it('does not match when an extra modifier is held', () => {
    expect(eventMatchesCombo(event('k', { ctrlKey: true, shiftKey: true }), 'mod+k')).toBe(false);
  });
});

describe('parseShortcutMap', () => {
  it('returns defaults for empty or malformed input', () => {
    expect(parseShortcutMap(null)).toEqual(DEFAULT_SHORTCUTS);
    expect(parseShortcutMap('not json')).toEqual(DEFAULT_SHORTCUTS);
  });

  it('keeps valid custom bindings', () => {
    expect(parseShortcutMap('{"newConnection":"mod+shift+n","commandPalette":"mod+j"}')).toEqual({
      newConnection: 'mod+shift+n',
      commandPalette: 'mod+j',
    });
  });

  it('falls back when two actions collide', () => {
    expect(parseShortcutMap('{"newConnection":"mod+k","commandPalette":"mod+k"}')).toEqual(DEFAULT_SHORTCUTS);
  });
});

describe('comboConflicts', () => {
  it('detects a combo bound to the other action', () => {
    expect(comboConflicts(DEFAULT_SHORTCUTS, 'newConnection', 'mod+k')).toBe(true);
  });

  it('accepts a free combo and rebinding the same action', () => {
    expect(comboConflicts(DEFAULT_SHORTCUTS, 'newConnection', 'mod+j')).toBe(false);
    expect(comboConflicts(DEFAULT_SHORTCUTS, 'newConnection', 'mod+n')).toBe(false);
  });
});

describe('formatCombo', () => {
  it('uses the platform modifier glyph', () => {
    expect(formatCombo('mod+k', true)).toBe('⌘K');
    expect(formatCombo('mod+shift+n', false)).toBe('Ctrl + SHIFT + N');
  });
});
