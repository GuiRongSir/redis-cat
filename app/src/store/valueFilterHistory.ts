import { create } from 'zustand';

import {
  isValueFilterSearchEntry,
  valueFilterSearchKey,
  type ValueFilterSearchEntry,
} from '../lib/valueFilter';

/** Recent searches of the structured value filter, kept per filter scope. */
export const VALUE_FILTER_HISTORY_KEY = 'rediscat.value.filterHistory';
const HISTORY_LIMIT = 20;

/**
 * A history written before the entries kept their search: the term alone. It
 * searched everywhere, with a plain contains, and over the whole value.
 */
function legacyEntry(text: string): ValueFilterSearchEntry {
  return { text: text.trim(), mode: 'contains', scope: 'any', range: null };
}

/** A stored value as an entry, whether it was written whole or as a bare term. */
function toEntry(value: unknown): ValueFilterSearchEntry | null {
  if (typeof value === 'string') {
    const legacy = legacyEntry(value);
    return legacy.text ? legacy : null;
  }
  if (!isValueFilterSearchEntry(value)) {
    return null;
  }
  // An entry written before the window was kept has none of them.
  return {
    text: value.text.trim(),
    mode: value.mode,
    scope: value.scope,
    range: value.range ?? null,
  };
}

/** Read the persisted histories. Corrupt JSON or unavailable storage degrades
 *  to an empty history rather than breaking the value panel. */
export function readValueFilterHistory(): Record<string, ValueFilterSearchEntry[]> {
  try {
    const raw = localStorage.getItem(VALUE_FILTER_HISTORY_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const entries: Record<string, ValueFilterSearchEntry[]> = {};
    for (const [scope, values] of Object.entries(parsed)) {
      if (!Array.isArray(values)) {
        continue;
      }
      const kept: ValueFilterSearchEntry[] = [];
      const seen = new Set<string>();
      for (const value of values) {
        const entry = toEntry(value);
        if (!entry) {
          continue;
        }
        const key = valueFilterSearchKey(entry);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        kept.push(entry);
        if (kept.length >= HISTORY_LIMIT) {
          break;
        }
      }
      if (kept.length > 0) {
        entries[scope] = kept;
      }
    }
    return entries;
  } catch {
    return {};
  }
}

function persist(entries: Record<string, ValueFilterSearchEntry[]>): void {
  try {
    localStorage.setItem(VALUE_FILTER_HISTORY_KEY, JSON.stringify(entries));
  } catch {
    // Storage can be blocked or full; the session history still works.
  }
}

interface ValueFilterHistoryState {
  entries: Record<string, ValueFilterSearchEntry[]>;
  /** Remember a search with the way it was matched and the window it ran in,
   *  newest first, at most 20 per scope. The same term under another mode,
   * scope or window is another search. */
  remember: (scope: string, entry: ValueFilterSearchEntry) => void;
  forget: (scope: string, entry: ValueFilterSearchEntry) => void;
  clear: (scope: string) => void;
}

export const useValueFilterHistoryStore = create<ValueFilterHistoryState>((set, get) => ({
  entries: readValueFilterHistory(),

  remember: (scope, entry) => {
    const text = entry.text.trim();
    const range = entry.range ?? null;
    if (!text && !range) {
      return;
    }
    const stored: ValueFilterSearchEntry = { text, mode: entry.mode, scope: entry.scope, range };
    const key = valueFilterSearchKey(stored);
    const entries = { ...get().entries };
    const others = (entries[scope] ?? []).filter((item) => valueFilterSearchKey(item) !== key);
    entries[scope] = [stored, ...others].slice(0, HISTORY_LIMIT);
    persist(entries);
    set({ entries });
  },

  forget: (scope, entry) => {
    if (!get().entries[scope]) {
      return;
    }
    const key = valueFilterSearchKey({ ...entry, text: entry.text.trim() });
    const entries = { ...get().entries };
    entries[scope] = entries[scope].filter((item) => valueFilterSearchKey(item) !== key);
    persist(entries);
    set({ entries });
  },

  clear: (scope) => {
    if (!get().entries[scope]) {
      return;
    }
    const entries = { ...get().entries };
    delete entries[scope];
    persist(entries);
    set({ entries });
  },
}));

/** Short alias for callers that prefer the store name without the suffix. */
export const useValueFilterHistory = useValueFilterHistoryStore;
