import { getCurrentWindow } from '@tauri-apps/api/window';

import { useKeyspaceStore } from '../store/keyspace';
import type { KeyspaceChangedEvent } from './types';

/** Broadcast after a write moved a key name in the index every window reads. */
export const KEYSPACE_CHANGED_EVENT = 'keyspace://changed';

/**
 * Feeds one window's write into this window's cached key list.
 *
 * The window that landed the write is named in `source` and reconciled its own
 * list before the event went out — taking it here as well would refresh the
 * same database twice for every local delete. A second window only ever shows
 * that database if it owns the connection, so in practice this is the key
 * window's write reaching the tab (or the connection's window) it moved from.
 */
export function applyKeyspaceChange(change: KeyspaceChangedEvent): void {
  if (change.source === currentWindowLabel()) {
    return;
  }
  void useKeyspaceStore.getState().applyRemoteChange(change);
}

/** Label of this web view's window, or null where there is no window API. */
function currentWindowLabel(): string | null {
  try {
    return getCurrentWindow().label;
  } catch {
    // A plain browser preview has no window metadata; no event reaches it.
    return null;
  }
}