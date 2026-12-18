import { create } from 'zustand';

import type { ConfigDiffKind } from '../lib/configDiff';
import type { IpcError } from '../lib/types';

/** How the comparison is read: sorted into a table, or as the two reports came. */
export type DiffViewMode = 'table' | 'raw';

/** One instance's answer, kept as text so both views can read it. */
export interface DiffSides {
  left: string;
  right: string;
}

/** An instance that could not be compared, named so the page can say which one
 *  went quiet — and offer to connect it rather than leaving the reader to guess. */
export interface DiffFailure {
  /** The connection behind the side, so the page can open it again. */
  connectionId: string;
  /** Which end of the comparison it was. */
  side: 'left' | 'right';
  /** The instance's own name, as the list spells it. */
  name: string;
  /** `host:port`, so two instances of the same name are told apart. */
  address: string;
  error: IpcError;
  /** Whether the liveness probe failed, or the report itself did. */
  stage: 'probe' | 'read';
}

interface ConfigDiffState {
  /** The pair chosen, the reports read and the filters set are the work of a
   *  visit, not of a mount: the page steps out of the way when another module
   *  takes the main area, and coming back lands on the same reading. */
  left: string;
  right: string;
  sides: DiffSides | null;
  /** A comparison in flight. The requests belong to the store so leaving the
   *  page mid-read does not strand a spinner on the next visit. */
  loading: boolean;
  failures: DiffFailure[];
  search: string;
  kind: ConfigDiffKind | 'all';
  mode: DiffViewMode;
  setLeft: (id: string) => void;
  setRight: (id: string) => void;
  begin: () => void;
  settle: (sides: DiffSides | null, failures: DiffFailure[]) => void;
  endLoading: () => void;
  setSearch: (search: string) => void;
  setKind: (kind: ConfigDiffKind | 'all') => void;
  setMode: (mode: DiffViewMode) => void;
}

export const useConfigDiffStore = create<ConfigDiffState>((set) => ({
  left: '',
  right: '',
  sides: null,
  loading: false,
  failures: [],
  search: '',
  kind: 'all',
  mode: 'table',
  setLeft: (left) => set({ left }),
  setRight: (right) => set({ right }),
  begin: () => set({ loading: true, failures: [] }),
  // A pair that answered starts a new reading, so the filters that narrowed the
  // last one are released with it.
  settle: (sides, failures) =>
    set(sides ? { sides, failures, search: '', kind: 'all' } : { sides, failures }),
  endLoading: () => set({ loading: false }),
  setSearch: (search) => set({ search }),
  setKind: (kind) => set({ kind }),
  setMode: (mode) => set({ mode }),
}));
