import { create } from 'zustand';

interface RedactState {
  /**
   * Entries opened past a gate for the rest of this session, keyed by
   * `valueEntryId`. Deliberately not persisted: a reveal is a glance, and a
   * restart should hide the value again rather than remember it shown.
   */
  revealed: Record<string, boolean>;
  reveal: (entryId: string) => void;
  /** Shut a gate that was opened earlier; opening the entry again calls this. */
  conceal: (entryId: string) => void;
}

/**
 * The one piece of redaction state the app owns itself. The rules are carried
 * by each connection profile — see `ConnectionProfile.redactRules` — because
 * what counts as a secret differs from one server to the next; only the fact
 * that a value was opened in this session is app-wide.
 */
export const useRedactStore = create<RedactState>((set) => ({
  revealed: {},
  reveal: (entryId) => set((state) => ({ revealed: { ...state.revealed, [entryId]: true } })),
  // Idempotent, and it only builds a new record when there was something to
  // forget, so re-opening a tab that was never opened never wakes its panel.
  conceal: (entryId) =>
    set((state) => {
      if (!state.revealed[entryId]) {
        return state;
      }
      const revealed = { ...state.revealed };
      delete revealed[entryId];
      return { revealed };
    }),
}));
