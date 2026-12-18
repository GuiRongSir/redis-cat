import { create } from 'zustand';

import {
  comboConflicts,
  DEFAULT_SHORTCUTS,
  parseShortcutMap,
  type ShortcutId,
  type ShortcutMap,
} from '../lib/shortcuts';

const STORAGE_KEY = 'rediscat.shortcuts';

function readShortcuts(): ShortcutMap {
  try {
    return parseShortcutMap(localStorage.getItem(STORAGE_KEY));
  } catch {
    return { ...DEFAULT_SHORTCUTS };
  }
}

function writeShortcuts(map: ShortcutMap): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // A failed write must not stop the shortcut from working this session.
  }
}

interface ShortcutState {
  shortcuts: ShortcutMap;
  /** The action currently capturing a key, or null. Global handling pauses meanwhile. */
  capturing: ShortcutId | null;
  setCapturing: (id: ShortcutId | null) => void;
  /** Returns false when the combination is already used by another action. */
  setShortcut: (id: ShortcutId, combo: string) => boolean;
  resetShortcuts: () => void;
}

export const useShortcutStore = create<ShortcutState>((set, get) => ({
  shortcuts: readShortcuts(),
  capturing: null,
  setCapturing: (capturing) => set({ capturing }),
  setShortcut: (id, combo) => {
    if (comboConflicts(get().shortcuts, id, combo)) {
      return false;
    }
    const shortcuts = { ...get().shortcuts, [id]: combo };
    writeShortcuts(shortcuts);
    set({ shortcuts });
    return true;
  },
  resetShortcuts: () => {
    const shortcuts = { ...DEFAULT_SHORTCUTS };
    writeShortcuts(shortcuts);
    set({ shortcuts });
  },
}));

export { STORAGE_KEY as SHORTCUTS_STORAGE_KEY };
