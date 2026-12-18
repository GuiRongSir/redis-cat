import type { KeyCandidate } from './completion';
import { api } from './ipc';

/** Keys one `SCAN` step examines. A hint to the server, not a match count. */
const STEP_BATCH = 1_000;
/** Enough names to fill the tip list; past this the walk stops. */
const TARGET = 100;
/** Ceiling on cursor steps, so a needle that matches nothing in a million-key
 *  database cannot turn one keystroke into a sweep of the whole keyspace. */
const MAX_STEPS = 40;
/** And a wall-clock ceiling, because a step's cost belongs to the server. */
const MAX_MS = 500;

/**
 * Escape a typed needle so the server matches it literally. `SCAN MATCH` speaks
 * globs, while `*`, `?`, `[` and `\` are ordinary characters in a key name.
 */
export function escapeGlob(needle: string): string {
  return needle.replace(/([*?[\]\\])/g, '\\$1');
}

/**
 * The names one walk returned, and how much of the keyspace the walk actually
 * covered. `needle` is kept because a shorter needle's result is a superset of
 * any longer one typed on from it (the server matches substrings), which is what
 * lets the console answer the next keystroke without another round trip.
 */
export interface KeySuggestion {
  needle: string;
  items: KeyCandidate[];
  /** True when the walk stopped on its budget, so names may be missing. */
  partial: boolean;
}

/**
 * The key names matching `needle`, read from the server as it is right now.
 *
 * The console completes from the live keyspace rather than from the browser's
 * cached index, because the console is the thing changing that keyspace: a
 * snapshot keeps offering the names a `DEL` just removed and never learns the
 * one a `SET` just wrote. `SCAN MATCH` is current by construction, and it also
 * reaches keys a paginated browse never loaded.
 */
export async function searchKeyNames(
  connectionId: string,
  db: number,
  needle: string,
): Promise<KeySuggestion> {
  const pattern = escapeGlob(needle);
  const found = new Map<string, KeyCandidate>();
  const started = Date.now();
  let cursor = 0;
  let exhausted = true;
  let step = 0;
  for (; step < MAX_STEPS; step += 1) {
    const page = await api.keyspaceSearch(connectionId, db, pattern, null, cursor, STEP_BATCH);
    for (const item of page.items) {
      if (!found.has(item.key)) {
        found.set(item.key, { key: item.key, keyType: item.keyType });
      }
    }
    cursor = page.cursor;
    exhausted = page.exhausted;
    if (exhausted || found.size >= TARGET || Date.now() - started > MAX_MS) {
      break;
    }
  }
  // Server order is whatever the cursor met first; ranking is prefix-first but
  // otherwise preserves this order, so equal candidates would jump around
  // between keystrokes unless the walk is sorted once here.
  const items = [...found.values()].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
  return { needle, items, partial: !exhausted };
}
