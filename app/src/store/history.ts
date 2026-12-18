import { create } from 'zustand';

import {
  EMPTY_HISTORY_FILTER,
  historyQuery,
  type HistoryFilter,
} from '../lib/history';
import { api, toIpcError } from '../lib/ipc';
import { HISTORY_PAGE_SIZE, type HistorySort, type OperationRecord } from '../lib/types';

interface HistoryState {
  /** The page currently in view; the backend does the filtering and paging. */
  rows: OperationRecord[];
  /** Rows the same filter matches overall, which is what the pager counts. */
  total: number;
  loading: boolean;
  error: string | null;
  /** What the controls are set to. Editing them costs nothing. */
  filter: HistoryFilter;
  /** What the rows on view were actually queried with. */
  applied: HistoryFilter;
  /** Zero-based page of `pageSize` rows out of `total`. */
  pageIndex: number;
  pageSize: number;
  /** Which column SQLite ordered the rows by; null leaves them newest-first. */
  sort: { id: HistorySort; desc: boolean } | null;
  /** Rows ticked for a batch action; survives paging but not a new query. */
  checkedIds: string[];
  patchFilter: (patch: Partial<HistoryFilter>) => void;
  applyFilter: () => void;
  resetFilter: () => void;
  setPageIndex: (index: number) => void;
  setPageSize: (size: number) => void;
  setSort: (id: HistorySort | null, desc: boolean) => void;
  setChecked: (ids: string[]) => void;
  reload: () => Promise<void>;
  remove: (ids: string[]) => Promise<void>;
  clear: () => Promise<void>;
}

/**
 * Requests are answered in whichever order the backend likes, so a reply is
 * dropped as soon as a newer one has been asked for. Without this a slow wide
 * query could paint itself over the fast narrow one that followed it.
 */
let sequenced = 0;

export const useHistoryStore = create<HistoryState>((set, get) => ({
  rows: [],
  total: 0,
  loading: false,
  error: null,
  filter: EMPTY_HISTORY_FILTER,
  applied: EMPTY_HISTORY_FILTER,
  pageIndex: 0,
  pageSize: HISTORY_PAGE_SIZE,
  sort: null,
  checkedIds: [],

  reload: async () => {
    const ticket = ++sequenced;
    const { applied, pageIndex, pageSize, sort } = get();
    set({ loading: true, error: null });
    try {
      const page = await api.historyQuery(
        historyQuery(applied, sort, pageIndex * pageSize, pageSize),
      );
      if (ticket !== sequenced) {
        return;
      }
      // A ticked row that no longer matches the filter leaves the selection.
      const kept = new Set(page.rows.map((row) => row.id));
      set((state) => ({
        rows: page.rows,
        total: page.total,
        loading: false,
        checkedIds: state.checkedIds.filter((id) => kept.has(id)),
      }));
    } catch (cause) {
      if (ticket !== sequenced) {
        return;
      }
      set({ loading: false, error: toIpcError(cause).message });
    }
  },

  patchFilter: (patch) => set((state) => ({ filter: { ...state.filter, ...patch } })),

  applyFilter: () => {
    // The query the controls ask for, run from the first page: a narrowing can
    // empty the page on view, and a selection belongs to the page it was made on.
    set((state) => ({ applied: state.filter, pageIndex: 0, checkedIds: [] }));
    void get().reload();
  },

  resetFilter: () => {
    set({
      filter: EMPTY_HISTORY_FILTER,
      applied: EMPTY_HISTORY_FILTER,
      pageIndex: 0,
      checkedIds: [],
    });
    void get().reload();
  },

  setPageIndex: (index) => {
    const { pageIndex, total, pageSize } = get();
    const last = Math.max(0, Math.ceil(total / pageSize) - 1);
    const next = Math.min(Math.max(index, 0), last);
    if (next === pageIndex) {
      return;
    }
    set({ pageIndex: next, checkedIds: [] });
    void get().reload();
  },

  setPageSize: (size) => {
    set({ pageSize: size, pageIndex: 0, checkedIds: [] });
    void get().reload();
  },

  setSort: (id, desc) => {
    set({ sort: id ? { id, desc } : null, pageIndex: 0, checkedIds: [] });
    void get().reload();
  },

  setChecked: (ids) => set({ checkedIds: ids }),

  remove: async (ids) => {
    if (ids.length === 0) {
      return;
    }
    try {
      await api.historyDelete(ids);
    } catch (cause) {
      set({ error: toIpcError(cause).message });
      return;
    }
    // Removing the whole last page would otherwise leave an empty window.
    const { rows, pageIndex } = get();
    if (rows.length === ids.length && pageIndex > 0) {
      set({ pageIndex: pageIndex - 1 });
    }
    await get().reload();
  },

  clear: async () => {
    try {
      // What leaves is what is on view, so the scope is the applied filter's.
      await api.historyClear(get().applied.connId);
    } catch (cause) {
      set({ error: toIpcError(cause).message });
      return;
    }
    set({ checkedIds: [] });
    await get().reload();
  },
}));

/**
 * Best-effort refresh after a successful write so an open history grid stays
 * current. Errors are swallowed: a stale page is never worth failing a write.
 */
export function refreshHistory(): void {
  void useHistoryStore.getState().reload();
}
