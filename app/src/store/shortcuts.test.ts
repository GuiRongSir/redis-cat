import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_SHORTCUTS } from '../lib/shortcuts';
import { SHORTCUTS_STORAGE_KEY, useShortcutStore } from './shortcuts';

function installStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  } as Storage;
}

let storage: Storage;

beforeEach(() => {
  storage = installStorage();
  vi.stubGlobal('localStorage', storage);
  useShortcutStore.setState({ shortcuts: { ...DEFAULT_SHORTCUTS } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useShortcutStore', () => {
  it('sets a free combination and persists it', () => {
    const ok = useShortcutStore.getState().setShortcut('commandPalette', 'mod+j');
    expect(ok).toBe(true);
    expect(useShortcutStore.getState().shortcuts.commandPalette).toBe('mod+j');
    expect(storage.getItem(SHORTCUTS_STORAGE_KEY)).toContain('mod+j');
  });

  it('refuses a combination already used by the other action', () => {
    const ok = useShortcutStore.getState().setShortcut('newConnection', 'mod+k');
    expect(ok).toBe(false);
    expect(useShortcutStore.getState().shortcuts).toEqual(DEFAULT_SHORTCUTS);
  });

  it('allows rebinding an action to its current combination', () => {
    expect(useShortcutStore.getState().setShortcut('newConnection', 'mod+n')).toBe(true);
  });

  it('resets to defaults and persists the reset', () => {
    useShortcutStore.getState().setShortcut('commandPalette', 'mod+j');
    useShortcutStore.getState().resetShortcuts();
    expect(useShortcutStore.getState().shortcuts).toEqual(DEFAULT_SHORTCUTS);
    expect(storage.getItem(SHORTCUTS_STORAGE_KEY)).toContain('mod+k');
  });
});
