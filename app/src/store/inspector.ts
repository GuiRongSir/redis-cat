import { create } from 'zustand';

import { useEditionStore } from './edition';
import { useKeyspaceStore } from './keyspace';
import { useUiStore } from './ui';
import { useValueStore, valueEntryId } from './value';

/**
 * One open tab in the key inspector. The id is stable for the tab's whole life
 * — renaming a key retargets the tab instead of replacing it — so drafts and
 * scroll positions survive both a rename and a switch to another tab.
 */
export interface InspectorTab {
  id: string;
  db: number;
  key: string;
}

/** Tabs per connection: each live connection keeps its own strip. */
interface ConnTabs {
  tabs: InspectorTab[];
  activeId: string | null;
}

export type OpenTabResult =
  | { status: 'focused'; tab: InspectorTab }
  | { status: 'opened'; tab: InspectorTab }
  /** The cap was hit; `active` is the tab that stayed in front (if any). */
  | { status: 'limit'; active: InspectorTab | null; limit: number };

interface InspectorState {
  byConn: Record<string, ConnTabs>;
  /**
   * Tabs holding a draft that has not been written yet. A hidden tab keeps its
   * editor mounted, so this is the strip's only way to know that closing one
   * would cost the reader work — the panel body reports its own state here.
   */
  unsaved: Record<string, boolean>;
  /** Report whether a tab holds an unsaved draft; false drops its mark. */
  setUnsaved: (id: string, unsaved: boolean) => void;
  /** Focus the tab for (db, key), opening one when needed. */
  open: (connectionId: string, db: number, key: string) => OpenTabResult;
  /** Close one tab and hand focus to its neighbour (left first). */
  close: (connectionId: string, id: string) => void;
  /** Close whatever tab holds (db, key); used when the key itself goes away. */
  closeKey: (connectionId: string, db: number, key: string) => void;
  closeOthers: (connectionId: string, id: string) => void;
  closeAll: (connectionId: string) => void;
  /** Move a tab so it lands at `toIndex` in its connection's strip. */
  move: (connectionId: string, id: string, toIndex: number) => void;
  /** Point an existing tab at a renamed key, keeping its id and local state. */
  retarget: (connectionId: string, id: string, db: number, key: string) => void;
  /** Drop every tab of a connection (connection closed). */
  forget: (connectionId: string) => void;
}

const EMPTY_TABS: ConnTabs = { tabs: [], activeId: null };

let nextTabId = 1;

export const useInspectorStore = create<InspectorState>((set, get) => {
  const tabsOf = (connectionId: string): ConnTabs => get().byConn[connectionId] ?? EMPTY_TABS;

  const write = (connectionId: string, next: ConnTabs) =>
    set((state) => ({ byConn: { ...state.byConn, [connectionId]: next } }));

  /** Drop the cached value of every tab that is going away. */
  const forgetEntries = (connectionId: string, tabs: InspectorTab[]) => {
    const store = useValueStore.getState();
    tabs.forEach((tab) => store.forgetEntry(valueEntryId(connectionId, tab.db, tab.key)));
  };

  /** A tab that is gone cannot be asked about its draft any more. */
  const forgetUnsaved = (ids: string[]) =>
    set((state) => {
      const next = { ...state.unsaved };
      let dropped = false;
      ids.forEach((id) => {
        if (id in next) {
          delete next[id];
          dropped = true;
        }
      });
      return dropped ? { unsaved: next } : {};
    });

  return {
    byConn: {},
    unsaved: {},
    setUnsaved: (id, unsaved) =>
      set((state) => {
        if ((state.unsaved[id] === true) === unsaved) {
          return {};
        }
        const next = { ...state.unsaved };
        if (unsaved) {
          next[id] = true;
        } else {
          delete next[id];
        }
        return { unsaved: next };
      }),
    open: (connectionId, db, key) => {
      const current = tabsOf(connectionId);
      const existing = current.tabs.find((tab) => tab.db === db && tab.key === key);
      if (existing) {
        if (current.activeId !== existing.id) {
          write(connectionId, { ...current, activeId: existing.id });
        }
        return { status: 'focused', tab: existing };
      }
      // A full strip refuses the new tab outright rather than evicting someone
      // else's unsaved work; the unlimited switch lifts the cap. The basic
      // edition is single-tab regardless of the stored preference.
      const { inspectorTabLimit, inspectorUnlimited } = useUiStore.getState();
      const info = useEditionStore.getState().info;
      // An unloaded edition snapshot must not block work: tests and the first
      // frames before IPC answers both see `null`.
      const multiTab = info === null || info.capabilities.multiTab;
      const limit = multiTab && inspectorUnlimited ? 0 : multiTab ? inspectorTabLimit : 1;
      if (limit > 0 && current.tabs.length >= limit) {
        return {
          status: 'limit',
          active: current.tabs.find((tab) => tab.id === current.activeId) ?? null,
          limit,
        };
      }
      const tab: InspectorTab = { id: `it${nextTabId++}`, db, key };
      write(connectionId, { tabs: [...current.tabs, tab], activeId: tab.id });
      return { status: 'opened', tab };
    },
    close: (connectionId, id) => {
      const current = tabsOf(connectionId);
      const index = current.tabs.findIndex((tab) => tab.id === id);
      if (index === -1) {
        return;
      }
      const closing = current.tabs[index];
      const remaining = current.tabs.filter((tab) => tab.id !== id);
      const wasActive = current.activeId === id;
      // Left neighbour first; the slot at `index` already holds the right one
      // once the closing tab is gone, so fall back to it at the row's start.
      const next = wasActive
        ? (remaining[index - 1] ?? remaining[index] ?? null)
        : (remaining.find((tab) => tab.id === current.activeId) ?? null);
      write(connectionId, { tabs: remaining, activeId: next?.id ?? null });
      forgetEntries(connectionId, [closing]);
      forgetUnsaved([id]);
      // Closing a background tab leaves the highlight where it was.
      if (wasActive) {
        useKeyspaceStore
          .getState()
          .selectKey(connectionId, next?.db ?? closing.db, next?.key ?? null);
      }
    },
    closeKey: (connectionId, db, key) => {
      const tab = tabsOf(connectionId).tabs.find((item) => item.db === db && item.key === key);
      if (tab) {
        get().close(connectionId, tab.id);
        return;
      }
      // Single-tab mode keeps no tab: drop the cached value and the row mark.
      useValueStore.getState().forgetEntry(valueEntryId(connectionId, db, key));
      useKeyspaceStore.getState().selectKey(connectionId, db, null);
    },
    closeOthers: (connectionId, id) => {
      const current = tabsOf(connectionId);
      const keep = current.tabs.find((tab) => tab.id === id);
      if (!keep) {
        return;
      }
      forgetEntries(
        connectionId,
        current.tabs.filter((tab) => tab.id !== id),
      );
      forgetUnsaved(current.tabs.filter((tab) => tab.id !== id).map((tab) => tab.id));
      write(connectionId, { tabs: [keep], activeId: keep.id });
      useKeyspaceStore.getState().selectKey(connectionId, keep.db, keep.key);
    },
    closeAll: (connectionId) => {
      const current = tabsOf(connectionId);
      const active = current.tabs.find((tab) => tab.id === current.activeId) ?? null;
      forgetEntries(connectionId, current.tabs);
      forgetUnsaved(current.tabs.map((tab) => tab.id));
      write(connectionId, EMPTY_TABS);
      if (active) {
        useKeyspaceStore.getState().selectKey(connectionId, active.db, null);
      }
    },
    move: (connectionId, id, toIndex) => {
      const current = tabsOf(connectionId);
      const from = current.tabs.findIndex((tab) => tab.id === id);
      if (from === -1) {
        return;
      }
      // The tab is lifted out first, so the target is an index among the tabs
      // that stay — the same reading the connection strip gives a move.
      const moved = current.tabs[from];
      const rest = current.tabs.filter((tab) => tab.id !== id);
      const target = Math.max(0, Math.min(toIndex, rest.length));
      if (target === from) {
        return;
      }
      rest.splice(target, 0, moved);
      write(connectionId, { ...current, tabs: rest });
    },
    retarget: (connectionId, id, db, key) =>
      set((state) => {
        const current = state.byConn[connectionId] ?? EMPTY_TABS;
        return {
          byConn: {
            ...state.byConn,
            [connectionId]: {
              ...current,
              tabs: current.tabs.map((tab) => (tab.id === id ? { ...tab, db, key } : tab)),
            },
          },
        };
      }),
    forget: (connectionId) => {
      const current = get().byConn[connectionId];
      if (!current) {
        return;
      }
      forgetEntries(connectionId, current.tabs);
      forgetUnsaved(current.tabs.map((tab) => tab.id));
      set((state) => {
        const { [connectionId]: _dropped, ...byConn } = state.byConn;
        return { byConn };
      });
    },
  };
});
