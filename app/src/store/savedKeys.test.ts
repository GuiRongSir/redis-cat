import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type { SavedKey } from '../lib/types';
import { applySavedKeysChange, SAVED_KEYS_CHANGED_EVENT, useSavedKeysStore } from './savedKeys';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

vi.mock('../lib/ipc', () => ({
  api: {
    keyFavoriteList: vi.fn(),
    keyFavoriteAdd: vi.fn(),
    keyFavoriteRemove: vi.fn(),
    keyHistoryList: vi.fn(),
    keyHistoryRecord: vi.fn(),
    keyHistoryRemove: vi.fn(),
    keyFavoriteClear: vi.fn(),
    keyHistoryClear: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    detail: null,
    retryable: false,
  }),
}));

vi.mock('./licenseNotice', () => ({
  useLicenseNoticeStore: { getState: () => ({ inline: 0, nudgeInline: vi.fn() }) },
}));

const favorite = (key: string, db = 0): SavedKey => ({
  id: `f-${db}-${key}`,
  connId: 'c1',
  db,
  key,
  at: 1,
  keyType: 'list',
});

describe('saved keys store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSavedKeysStore.setState({ favorites: {}, history: {} });
    let pinned = ['a'];
    vi.mocked(api.keyFavoriteList).mockImplementation(async () => pinned.map((key) => favorite(key)));
    vi.mocked(api.keyHistoryList).mockResolvedValue([]);
    vi.mocked(api.keyFavoriteAdd).mockImplementation(async (_id, _db, key) => {
      if (!pinned.includes(key)) {
        pinned = [...pinned, key];
      }
    });
    vi.mocked(api.keyFavoriteRemove).mockImplementation(async (_id, _db, key) => {
      pinned = pinned.filter((item) => item !== key);
    });
  });

  it('loads both shelves for a connection', async () => {
    await useSavedKeysStore.getState().load('c1');
    expect(useSavedKeysStore.getState().favorites['c1']).toEqual([favorite('a')]);
    expect(useSavedKeysStore.getState().history['c1']).toEqual([]);
  });

  it('reloads both shelves after another window reports a change', async () => {
    await useSavedKeysStore.getState().load('c1');
    expect(useSavedKeysStore.getState().favorites['c1']).toEqual([favorite('a')]);
    vi.mocked(api.keyFavoriteList).mockResolvedValueOnce([favorite('b')]);
    vi.mocked(api.keyHistoryList).mockResolvedValueOnce([favorite('h')]);

    await applySavedKeysChange({ connId: 'c1', db: 0 });

    expect(useSavedKeysStore.getState().favorites['c1']).toEqual([favorite('b')]);
    expect(useSavedKeysStore.getState().history['c1']).toEqual([favorite('h')]);
  });

  it('uses the shared saved keys event name', () => {
    expect(SAVED_KEYS_CHANGED_EVENT).toBe('saved://changed');
  });

  it('pins a key and reports its state', async () => {
    await useSavedKeysStore.getState().load('c1');
    expect(useSavedKeysStore.getState().isFavorite('c1', 0, 'b')).toBe(false);
    await useSavedKeysStore.getState().toggleFavorite('c1', 0, 'b', 'hash');
    expect(api.keyFavoriteAdd).toHaveBeenCalledWith('c1', 0, 'b', 'hash');
    expect(useSavedKeysStore.getState().isFavorite('c1', 0, 'b')).toBe(true);
  });

  it('unpins a key that is already pinned', async () => {
    await useSavedKeysStore.getState().load('c1');
    await useSavedKeysStore.getState().toggleFavorite('c1', 0, 'a');
    expect(api.keyFavoriteRemove).toHaveBeenCalledWith('c1', 0, 'a');
    expect(useSavedKeysStore.getState().isFavorite('c1', 0, 'a')).toBe(false);
  });

  it('records a visit through the api', async () => {
    await useSavedKeysStore.getState().recordVisit('c1', 2, 'demo', 'list');
    expect(api.keyHistoryRecord).toHaveBeenCalledWith('c1', 2, 'demo', 'list');
  });

  it('removes a history entry through the api', async () => {
    await useSavedKeysStore.getState().removeHistory('c1', 0, 'old');
    expect(api.keyHistoryRemove).toHaveBeenCalledWith('c1', 0, 'old');
  });

  it('clears the pinned shelf through the api', async () => {
    let pinned = ['a'];
    vi.mocked(api.keyFavoriteList).mockImplementation(async () => pinned.map((key) => favorite(key)));
    vi.mocked(api.keyFavoriteClear).mockImplementation(async () => {
      pinned = [];
    });
    await useSavedKeysStore.getState().load('c1');
    await useSavedKeysStore.getState().clearFavorites('c1', 0);
    expect(api.keyFavoriteClear).toHaveBeenCalledWith('c1', 0);
    expect(useSavedKeysStore.getState().favorites['c1']).toEqual([]);
  });

  it('clears the visit history through the api', async () => {
    vi.mocked(api.keyHistoryClear).mockResolvedValue();
    await useSavedKeysStore.getState().clearHistory('c1', 2);
    expect(api.keyHistoryClear).toHaveBeenCalledWith('c1', 2);
  });

  it('removes only the deleted keys from both shelves', async () => {
    vi.mocked(api.keyFavoriteList).mockResolvedValue([
      favorite('a', 0),
      favorite('b', 0),
      favorite('c', 1),
    ]);
    vi.mocked(api.keyHistoryList).mockResolvedValue([
      favorite('a', 0),
      favorite('d', 0),
    ]);
    await useSavedKeysStore.getState().load('c1');
    await useSavedKeysStore.getState().removeForKeys('c1', 0, ['a', 'd']);

    expect(api.keyFavoriteRemove).toHaveBeenCalledWith('c1', 0, 'a');
    expect(api.keyHistoryRemove).toHaveBeenCalledWith('c1', 0, 'a');
    expect(api.keyHistoryRemove).toHaveBeenCalledWith('c1', 0, 'd');
    expect(api.keyFavoriteRemove).not.toHaveBeenCalledWith('c1', 0, 'b');
    expect(api.keyFavoriteRemove).not.toHaveBeenCalledWith('c1', 1, 'c');
  });

  it('clears saved keys covered by a deleted folder prefix', async () => {
    vi.mocked(api.keyFavoriteList).mockResolvedValue([
      favorite('toolkit:probe', 0),
      favorite('other:key', 0),
    ]);
    vi.mocked(api.keyHistoryList).mockResolvedValue([]);
    await useSavedKeysStore.getState().load('c1');
    await useSavedKeysStore.getState().removeForKeys('c1', 0, ['toolkit:']);

    expect(api.keyFavoriteRemove).toHaveBeenCalledWith('c1', 0, 'toolkit:probe');
    expect(api.keyFavoriteRemove).not.toHaveBeenCalledWith('c1', 0, 'other:key');
  });
});
