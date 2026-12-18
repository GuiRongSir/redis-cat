import { create } from 'zustand';

import type { KeyType, RdbKey, RdbReport } from '../lib/types';

/** Which half of the page is in front: the browser, or the report. */
export type RdbTab = 'browse' | 'stats';

/** How the browser draws the keys: the one-page table, or the folded tree. */
export type RdbView = 'list' | 'tree';

/** How the report draws the type shares: its own table, or a ring. */
export type RdbTypeView = 'table' | 'pie';

/**
 * Where the reader had got to in the dump: which half of the page, which keys,
 * which key. These belong to the store rather than to the component because the
 * module page steps out of the way when another one takes the main area, and
 * coming back has to land on the same reading — a file that is still open is
 * not a file just opened.
 */
export interface RdbBrowse {
  tab: RdbTab;
  view: RdbView;
  typeView: RdbTypeView;
  db: number | null;
  search: string;
  keyType: KeyType | null;
  page: number;
  selected: RdbKey | null;
  valuePage: number;
}

const EMPTY_BROWSE: RdbBrowse = {
  tab: 'browse',
  view: 'list',
  typeView: 'table',
  db: null,
  search: '',
  keyType: null,
  page: 0,
  selected: null,
  valuePage: 0,
};

interface RdbState {
  /** The dump the offline page is showing, or null when none is open. */
  report: RdbReport | null;
  /** Where the reader is inside it; reset with the file it belongs to. */
  browse: RdbBrowse;
  setReport: (report: RdbReport | null) => void;
  patchBrowse: (partial: Partial<RdbBrowse>) => void;
}

/**
 * A dump stays open across visits to the module page: the reader keeps the
 * file's bytes in the app's own state, so remembering which file is open here
 * is what saves re-reading it every time the page comes back to the front.
 * Closing the dump clears this too, since the bytes are gone with it.
 *
 * A different file is a different reading: opening one puts the browser back at
 * its first page with no filters, rather than carrying the last dump's place
 * into a file that never had it.
 */
export const useRdbStore = create<RdbState>((set) => ({
  report: null,
  browse: EMPTY_BROWSE,
  setReport: (report) => set({ report, browse: EMPTY_BROWSE }),
  patchBrowse: (partial) =>
    set((state) => ({ browse: { ...state.browse, ...partial } })),
}));
