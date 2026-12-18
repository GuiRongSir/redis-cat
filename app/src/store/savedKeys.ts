import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create } from 'zustand';

import { api, toIpcError } from '../lib/ipc';
import type { SavedKey, SavedKeysChangedEvent } from '../lib/types';
import { useLicenseNoticeStore } from './licenseNotice';

/** Broadcast after a favourite or history row changes in the app database. */
export const SAVED_KEYS_CHANGED_EVENT = 'saved://changed';

interface SavedKeysState {
  favorites: Record<string, SavedKey[]>;
  history: Record<string, SavedKey[]>;
  load: (connectionId: string) => Promise<void>;
  toggleFavorite: (
    connectionId: string,
    db: number,
    key: string,
    keyType?: string,
  ) => Promise<void>;
  isFavorite: (connectionId: string, db: number, key: string) => boolean;
  recordVisit: (connectionId: string, db: number, key: string, keyType?: string) => Promise<void>;
  removeHistory: (connectionId: string, db: number, key: string) => Promise<void>;
  clearFavorites: (connectionId: string, db: number) => Promise<void>;
  clearHistory: (connectionId: string, db: number) => Promise<void>;
  /** Drop saved rows for keys that are being deleted. Entries may be exact
   *  names or folder prefixes covering whole subtrees; both are matched in one
   *  pass over the shelves rather than one IPC round trip per key. */
  removeForKeys: (connectionId: string, db: number, keys: string[]) => Promise<void>;
}

function sameKey(row: SavedKey, db: number, key: string): boolean {
  return row.db === db && row.key === key;
}

export const useSavedKeysStore = create<SavedKeysState>((set, get) => ({
  favorites: {},
  history: {},

  load: async (connectionId) => {
    const [favorites, history] = await Promise.all([
      api.keyFavoriteList(connectionId),
      api.keyHistoryList(connectionId),
    ]);
    set((state) => ({
      favorites: { ...state.favorites, [connectionId]: favorites },
      history: { ...state.history, [connectionId]: history },
    }));
  },

  toggleFavorite: async (connectionId, db, key, keyType) => {
    const favorites = get().favorites[connectionId] ?? [];
    const pinned = favorites.some((row) => sameKey(row, db, key));
    try {
      if (pinned) {
        await api.keyFavoriteRemove(connectionId, db, key);
      } else {
        await api.keyFavoriteAdd(connectionId, db, key, keyType);
      }
      await get().load(connectionId);
    } catch (error) {
      if (toIpcError(error).code === 'licenseRequired') {
        const notice = useLicenseNoticeStore.getState();
        if (notice.inline > 0) {
          notice.nudgeInline();
        }
      }
      throw error;
    }
  },

  isFavorite: (connectionId, db, key) =>
    (get().favorites[connectionId] ?? []).some((row) => sameKey(row, db, key)),

  recordVisit: async (connectionId, db, key, keyType) => {
    await api.keyHistoryRecord(connectionId, db, key, keyType);
    await get().load(connectionId);
  },

  removeHistory: async (connectionId, db, key) => {
    await api.keyHistoryRemove(connectionId, db, key);
    await get().load(connectionId);
  },

  clearFavorites: async (connectionId, db) => {
    await api.keyFavoriteClear(connectionId, db);
    await get().load(connectionId);
  },

  clearHistory: async (connectionId, db) => {
    await api.keyHistoryClear(connectionId, db);
    await get().load(connectionId);
  },

  removeForKeys: async (connectionId, db, keys) => {
    if (keys.length === 0) {
      return;
    }
    const exact = new Set(keys.filter((key) => !key.endsWith(':')));
    // A ticked folder arrives as its prefix; a saved key under it has to go
    // too, even though the batch never listed the folder's members here.
    const prefixes = keys.filter((key) => key.endsWith(':'));
    const doomed = (key: string) =>
      exact.has(key) || prefixes.some((prefix) => key.startsWith(prefix));
    const favorites = get().favorites[connectionId] ?? [];
    const history = get().history[connectionId] ?? [];
    const pinned = favorites.filter((row) => row.db === db && doomed(row.key));
    const visited = history.filter((row) => row.db === db && doomed(row.key));
    if (pinned.length === 0 && visited.length === 0) {
      return;
    }
    await Promise.all([
      ...pinned.map((row) => api.keyFavoriteRemove(connectionId, db, row.key)),
      ...visited.map((row) => api.keyHistoryRemove(connectionId, db, row.key)),
    ]);
    await get().load(connectionId);
  },
}));

/** Re-read both shelves after another window changed either of them. */
export async function applySavedKeysChange(change: SavedKeysChangedEvent): Promise<void> {
  await useSavedKeysStore.getState().load(change.connId);
}

/** Listen for saved-key changes made in any window, including this one. */
export function listenSavedKeysChanges(): Promise<UnlistenFn> {
  return listen<SavedKeysChangedEvent>(SAVED_KEYS_CHANGED_EVENT, (event) => {
    void applySavedKeysChange(event.payload);
  });
}
