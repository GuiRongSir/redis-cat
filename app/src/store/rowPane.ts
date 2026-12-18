import { create } from 'zustand';

import type { EditableRowKind } from '../lib/rowDraft';

/**
 * A row a window is handing back.
 *
 * A row is not a tab of its own — it is the pane the grid opens over itself,
 * on the page that row sits on. So the way back cannot be a selection alone:
 * the tab has to land on the right page first, and only the grid can do that.
 * The request waits here until the grid for that key takes it, and is dropped
 * by that grid once the row is in the pane.
 */
export interface RowPaneRequest {
  connectionId: string;
  db: number;
  key: string;
  kind: EditableRowKind;
  address: string;
  /** The page the row sat on; the tab opens on its first page otherwise. */
  offset: number;
}

interface RowPaneState {
  pending: RowPaneRequest | null;
  request: (pending: RowPaneRequest) => void;
  clear: () => void;
}

export const useRowPaneStore = create<RowPaneState>((set) => ({
  pending: null,
  request: (pending) => set({ pending }),
  clear: () => set({ pending: null }),
}));
