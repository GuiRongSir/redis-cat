import { create } from 'zustand';

interface FavoriteStore {
  /** Increments on every bookmark write so an open shelf refetches its rows. */
  revision: number;
  bump: () => void;
}

/**
 * Bookmarks are written from two places: the shelf's own editor and the inline
 * action on a console row. This counter is the only signal the shelf needs — a
 * write from either place reaches it without the two components knowing about
 * each other.
 */
export const useFavoriteStore = create<FavoriteStore>((set) => ({
  revision: 0,
  bump: () => set((state) => ({ revision: state.revision + 1 })),
}));
