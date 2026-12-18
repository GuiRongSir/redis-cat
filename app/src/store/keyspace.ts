import { create } from 'zustand';

import i18n from '../i18n';
import { BATCH_LIMITS, chunkBySize, nameBytes, QUIET_LIMITS } from '../lib/chunks';
import { api, toIpcError } from '../lib/ipc';
import { buildTreeFromRows } from '../lib/keyspace';
import { refreshHistory } from './history';
import type { TaskRun } from './tasks';
import { useToastStore } from './toast';
import {
  idleProgress,
  keyQuery,
  type IndexProgress,
  type KeySummary,
  type KeyType,
  type KeyspaceChangedEvent,
  type KeyspaceStatus,
  type TreeFilter,
  type TreeNodeView,
} from '../lib/types';

/**
 * One loaded tree level: a window of direct children plus the paging cursor the
 * backend reported. `loaded` is how many children are cached (the next offset to
 * request); `hasMore` drives the row-level "load more sub-items" affordance so a
 * folder packing millions of keys never materializes (or renders) them at once.
 */
export interface TreeLevel {
  nodes: TreeNodeView[];
  hasMore: boolean;
  loaded: number;
  /**
   * Set when the level reached its guard and waits for the reader to say
   * whether it may page in more. The nodes it already holds stay on screen.
   * Absent on a level that never reached one, so a caller may build the simple
   * `nodes / hasMore / loaded` triple without naming it.
   */
  held?: boolean;
}

/** Direct children served per tree level (matches the backend `TREE_LEVEL_PAGE`). */
const TREE_LEVEL_PAGE = 500;

/**
 * How far one click may open a chain of single-child folders. Each level costs
 * one level fetch, and a delimiter hierarchy can run deep; the cap keeps a
 * pathological prefix from turning one click into an unbounded sweep.
 */
const AUTO_OPEN_DEPTH = 24;

/** Keys pulled by one "load more keys" step when the profile omits its own size. */
const DEFAULT_SCAN_BATCH = 10_000;

/**
 * Indexed keys at which a still-running catch-up stops and asks the reader
 * whether it may keep going.
 *
 * The index keeps every key name it has read: a million keys is roughly 60 MB,
 * ten million roughly 600 MB, and the seal it runs every ten thousand keys
 * re-copies the whole table (a second copy at peak). That is where a large
 * keyspace starts to cost memory and CPU, so the scan pauses there and the
 * reader decides. Continuing doubles the next figure instead of asking again
 * at every batch, so a ten-million-key database is asked a few times, not a
 * thousand.
 */
const SCAN_GUARD = 1_000_000;

/**
 * Loaded rows at which the flat window stops paging itself and asks the reader.
 *
 * A row is a whole key summary, so this is tens of megabytes of objects, and
 * the list rebuilds itself over the whole window for every page it appends.
 * Past this figure the reader decides whether to carry on.
 */
const LIST_GUARD = 200_000;

/**
 * Direct children one tree level may page in before it asks the reader. A level
 * this wide is already one folder holding ten thousand pages' worth of keys.
 */
const LEVEL_GUARD = 100_000;

/**
 * Where a connection's "do not ask again" answer is kept. It outlives the run,
 * so it lives in the webview's own storage rather than in this store's memory:
 * the panel has to know it the moment it opens a database, before anything has
 * been scanned.
 */
const GUARD_QUIET_KEY = 'rediscat.scanGuardQuiet';

/** Reads back the connections that turned the guard off for good, junk dropped. */
function readQuietGuards(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(GUARD_QUIET_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function persistQuietGuards(ids: Set<string>): void {
  try {
    localStorage.setItem(GUARD_QUIET_KEY, JSON.stringify([...ids]));
  } catch {
    // Storage that refuses the write only costs the answer its permanence.
  }
}

/** Matches a server-side search aims to fill per user action. */
const SEARCH_PAGE = 200;
/** `SCAN COUNT` hint per search step: keys examined, not matches returned. */
const SEARCH_SCAN_COUNT = 1_000;
/** Hard ceiling on steps one search action takes, bounding a sparse-match sweep. */
const SEARCH_MAX_STEPS = 50;

/**
 * Delete a key list slice by slice, reporting after each one.
 *
 * The backend pipelines a slice into a single `UNLINK`, so a run pays one round
 * trip per slice instead of one per key. The report is what gives the window
 * its frame back, and what lets a stop be honoured between two slices. A
 * stopped run resolves with the keys it already took: a deletion never pretends
 * to have finished what it did not.
 */
async function deleteInChunks(
  connectionId: string,
  db: number,
  keys: string[],
  task?: TaskRun,
  // A run that reports only its result widens its slices: nothing on screen is
  // following them, so the same delete costs a quarter of the round trips.
  limits = BATCH_LIMITS,
): Promise<string[]> {
  let done = 0;
  let removed = 0;
  for (const chunk of chunkBySize(keys, nameBytes, limits)) {
    if (task?.stopped()) {
      break;
    }
    removed += await api.keyDeleteMany(connectionId, db, chunk);
    done += chunk.length;
    await task?.step(done, removed);
  }
  return keys.slice(0, done);
}

/** Outcome of a subtree preview / delete. The backend returns the whole
 *  subtree; `truncated` is set only when the caller asked for a smaller bound. */
export interface SubtreeResult {
  keys: string[];
  truncated: boolean;
}

/**
 * Connection-level browsing state. One connection keeps a single *active*
 * database (the one driving the search box and batch bar) plus the set of
 * databases the user has expanded. Several databases can be open at once;
 * `activeDb` is just which one the search/batch controls target.
 */
export interface ConnState {
  activeDb: number;
  selectedKey: { db: number; key: string } | null;
  /**
   * Last clicked browse row across every open database, as `key:<name>` or
   * `node:<prefix>`. Only that one row is highlighted, so selecting a folder
   * never folds anything and switching rows clears the previous marker.
   */
  focusedRow: { db: number; id: string } | null;
  /**
   * Filter terms deliberately do NOT live here. Every database keeps its own
   * committed search, type and exact-match choice on its `DbEntry`, so switching
   * databases never inherits another one's filter (which used to show an empty
   * list where the new database's keys belong) and switching back restores the
   * terms that database was last browsed with.
   */
  expandedDbs: number[];
  /**
   * Whether this connection renders an expanded database as a flat key list
   * rather than its prefix tree. The store needs it to know which view a
   * committed term feeds: a flat list of hits, or a filtered tree.
   */
  flatView: boolean;
  error: string | null;
}

/**
 * Per-`(connection, database)` keyspace browsing state, backed by the backend
 * SCAN index. Each expanded database owns its own scan progress, page window
 * and cached tree levels, so browsing several databases at once never mixes
 * their data.
 */
export interface DbEntry {
  /** Database the last scan request was issued for; null until first scan. */
  scanRequestedFor: number | null;
  /** Committed filter text for this database's filter row. */
  search: string;
  /** Active key-type filter; null keeps every type. */
  filterType: KeyType | null;
  /** Whole-name (exact) matching for `search`; off means substring. */
  exact: boolean;
  /**
   * Read `search` as a complete Redis glob instead of a substring: the text is
   * handed to `SCAN MATCH` verbatim, so `user:*` stays a prefix pattern. Never
   * combined with `exact`, which describes the whole-name form of a term.
   */
  glob: boolean;
  progress: IndexProgress;
  /**
   * Keys indexed when the scan stopped to ask whether it may keep going; null
   * while no question is pending. The backend scan itself stays `paused` with
   * its cursor saved, so answering "continue" resumes the same index.
   */
  guard: number | null;
  /**
   * Rows loaded when the flat window stopped paging itself for a question;
   * null while nothing is waiting on the reader.
   */
  rowsHeld: number | null;
  /**
   * Set when the reader paused the scan by hand. The backend scan is still
   * `paused` with its cursor saved, so this only records who stopped it: the
   * panel shows "continue" instead of "pause" while it is set.
   */
  suspended: boolean;
  rows: KeySummary[];
  /** Exact match count; null when the server stopped counting early. */
  total: number | null;
  loadingRows: boolean;
  /** Loaded tree levels keyed by the queried prefix ('' is the root). */
  treeByPrefix: Record<string, TreeLevel>;
  /**
   * Delimiter the cached tree levels were split on. A silent refill after an
   * import wrote keys behind the panel's back needs it to re-read each level
   * faithfully, and the archive store that triggers it does not know it.
   */
  treeDelimiter: string;
  expanded: string[];
  treeLoading: boolean;
  /**
   * Server-side `SCAN MATCH` cursor for the active search, or null when no
   * search is running. Kept separate from the flat `rows` so a paused segmented
   * scan can still be searched across keys the index never loaded.
   */
  searchCursor: number | null;
  /** True once the search cursor returned to zero (every match is loaded). */
  searchExhausted: boolean;
}

function emptyDb(): DbEntry {
  return {
    scanRequestedFor: null,
    search: '',
    filterType: null,
    exact: false,
    glob: false,
    progress: idleProgress(),
    guard: null,
    rowsHeld: null,
    suspended: false,
    rows: [],
    total: 0,
    loadingRows: false,
    treeByPrefix: {},
    treeDelimiter: ':',
    expanded: [],
    treeLoading: false,
    searchCursor: null,
    searchExhausted: false,
  };
}

function dbKey(connectionId: string, db: number): string {
  return `${connectionId}:${db}`;
}

/** One cached tree level of one database, keyed for its guard figure. */
function levelKey(connectionId: string, db: number, prefix: string): string {
  return `${connectionId}:${db}:${prefix}`;
}

/** Parent prefix of a node (`user:42:name` → `user:42`, `user` → ``). */
function parentPrefix(prefix: string, delimiter: string): string {
  const index = prefix.lastIndexOf(delimiter);
  return index === -1 ? '' : prefix.slice(0, index);
}

/**
 * One database's filter row, with every term defaulted. The browse paths read it
 * through here so an absent term can never read as "a filter is set": a missing
 * `filterType` compared against `null` would look like an active type filter and
 * route a plain listing into a server-side search for an empty pattern.
 */
function filtersOf(entry: DbEntry | undefined): {
  search: string;
  filterType: KeyType | null;
  exact: boolean;
  glob: boolean;
} {
  return {
    search: entry?.search ?? '',
    filterType: entry?.filterType ?? null,
    exact: entry?.exact === true,
    glob: entry?.glob === true,
  };
}

/** Whether one database's row is currently narrowing what it lists. */
function hasFilter(entry: DbEntry | undefined): boolean {
  return Boolean(entry && (entry.search.trim().length > 0 || entry.filterType !== null));
}

/**
 * The index term a database's tree is narrowed to, or null when the level shows
 * every key. A type filter is deliberately absent: the index stores names only,
 * so a type narrowing keeps to the flat, server-side listing.
 */
export function treeFilterOf(entry: DbEntry | undefined): TreeFilter | null {
  const search = entry?.search.trim() ?? '';
  if (search.length === 0) {
    return null;
  }
  return { search, exact: entry?.exact === true, glob: entry?.glob === true };
}

const TERMINAL: KeyspaceStatus[] = ['paused', 'ready', 'cancelled', 'error'];

interface KeyspaceState {
  conns: Record<string, ConnState>;
  dbs: Record<string, DbEntry>;
  /** Authoritative per-db key counts (`INFO keyspace`), keyed by connection. */
  dbSizes: Record<string, Record<number, number>>;
  /** Seeds browsing state for a live connection, defaulting to its own db. */
  ensureConn: (connectionId: string, defaultDb: number) => void;
  /** Loads every database's key count so the list can show them unopened. */
  loadDbSizes: (connectionId: string) => Promise<void>;
  /** Marks a database active and makes sure it is expanded. */
  setActiveDb: (connectionId: string, db: number) => void;
  /** Tells the store how this connection renders keys (tree or flat list). */
  setFlatView: (connectionId: string, flat: boolean) => void;
  /** Flips a database's membership in the expanded set. */
  toggleDb: (connectionId: string, db: number) => void;
  startScan: (
    connectionId: string,
    db: number,
    keepLayout?: boolean,
    limit?: number,
  ) => Promise<void>;
  /** Continue a paused scan by one batch (`limit` keys) from the saved cursor. */
  scanMore: (connectionId: string, db: number, limit?: number) => Promise<void>;
  /** Load the rest of a paused scan in one go (backend-bounded hard cap). */
  scanAll: (connectionId: string, db: number) => Promise<void>;
  cancelScan: (connectionId: string, db: number) => Promise<void>;
  /** Lets a scan stopped at its guard keep going, doubling the next figure. */
  resumeScan: (connectionId: string, db: number) => void;
  /**
   * Allows the scan to keep going and stops the guard from asking again — for
   * this run, or, with `forever`, for every run after it.
   */
  resumeScanQuietly: (connectionId: string, db: number, forever?: boolean) => void;
  /** Stops feeding the scan another batch, its cursor kept for a resume. */
  pauseScan: (connectionId: string, db: number) => void;
  /** Lets a flat window that reached its row guard pull the next page. */
  resumeRows: (connectionId: string, db: number) => void;
  /** Lets one tree level that reached its guard page in more children. */
  resumeNode: (
    connectionId: string,
    db: number,
    prefix: string,
    delimiter: string,
  ) => Promise<void>;
  /** Applies a `keyspace://progress` event; refreshes rows when a scan settles. */
  applyProgress: (
    connectionId: string,
    db: number,
    progress: IndexProgress,
    delimiter?: string,
  ) => Promise<void>;
  /** Empties one database (`FLUSHDB`) and rebuilds an empty index. */
  flush: (connectionId: string, db: number) => Promise<boolean>;
  loadRows: (connectionId: string, db: number, append?: boolean) => Promise<void>;
  /**
   * Server-side `SCAN MATCH` search over the whole keyspace (not just the loaded
   * index slice). `append` continues from the saved cursor; a fresh call resets
   * it and replaces the page window.
   */
  searchKeys: (connectionId: string, db: number, append?: boolean) => Promise<void>;
  /** Routes a list refresh to search or index paging based on the active filters. */
  applyView: (connectionId: string, db: number, append?: boolean) => Promise<void>;
  /**
   * Re-reads everything a bulk write (an import, a batch delete/TTL/rename)
   * changed behind the panel's back: the flat list, every cached tree level in
   * place (open folders never collapse) and the per-database key counts. A
   * stale tree is not cosmetic — folder checkboxes compare the live selection
   * against the cached `keyCount`, so keys that no longer exist keep a
   * "select all" from ever settling into its checked state.
   */
  refreshAfterWrite: (connectionId: string, db: number) => Promise<void>;
  /**
   * Reconciles one database with a name change a *different* window landed.
   * The list this window shows came from pages it fetched itself, so nothing
   * downstream of the write updates it: the name that went away is dropped
   * from the rows at once, and then the window, the open folders and the
   * counts are re-read from the index both windows share. A database this
   * window never opened has nothing cached to fix and is left to its first
   * read.
   */
  applyRemoteChange: (change: KeyspaceChangedEvent) => Promise<void>;
  setSearch: (connectionId: string, db: number, search: string) => void;
  /**
   * Applies a profile's default pattern to a database carrying no filter of its
   * own, so opening it starts narrowed. Resolves whether it wrote anything: `*`
   * (or a blank pattern) selects every key, which is the unfiltered tree.
   */
  seedDefaultFilter: (connectionId: string, db: number, pattern: string) => boolean;
  /** Commits one database's filter-row type / exact-match / mode choices. */
  setFilters: (
    connectionId: string,
    db: number,
    filterType: KeyType | null,
    exact: boolean,
    glob: boolean,
  ) => void;
  /** Selects a key; makes its database the active one. */
  selectKey: (connectionId: string, db: number, key: string | null) => void;
  /** Highlights one browse row (`key:`/`node:` id) without folding anything. */
  focusRow: (connectionId: string, db: number, row: string | null) => void;
  /** Expands or collapses a tree node, lazily loading its children. */
  toggleNode: (
    connectionId: string,
    db: number,
    node: TreeNodeView,
    delimiter: string,
  ) => Promise<void>;
  /** Loads (or reloads) one tree level; the root uses the empty prefix. */
  loadTree: (connectionId: string, db: number, prefix: string, delimiter: string) => Promise<void>;
  /** Appends the next page of one already-loaded tree level. */
  loadMoreNode: (
    connectionId: string,
    db: number,
    prefix: string,
    delimiter: string,
  ) => Promise<void>;
  /**
   * Re-reads everything one row affects: the level that lists it, its own
   * children when open, the page window and the database key counts.
   */
  refreshNode: (
    connectionId: string,
    db: number,
    prefix: string,
    delimiter: string,
  ) => Promise<void>;
  /**
   * Lists every key below one folder prefix without deleting them, so the
   * confirmation can state what is about to go.
   */
  previewSubtree: (
    connectionId: string,
    db: number,
    prefix: string,
    delimiter: string,
    ownKey: string | null,
  ) => Promise<SubtreeResult | null>;
  /**
   * Deletes an explicit list of keys — one hit, the hits folded under a search
   * folder, a tree node, or a whole batch selection — and re-reads everything
   * the keyspace area shows: the page window, every open tree level and the
   * database counts. Resolves with the removed keys, or null on failure.
   * `task` reports the chunk tally and carries a stop, so a folder that holds
   * hundreds of thousands of keys is a run the reader can watch and end.
   * `quiet` drops the tally and widens the slices instead: the operator asked
   * for the result alone, so nothing is painted while it runs.
   */
  deleteRows: (
    connectionId: string,
    db: number,
    keys: string[],
    task?: TaskRun,
    quiet?: boolean,
  ) => Promise<string[] | null>;
  /** Drops all browsing state for a connection (disconnect). */
  resetConn: (connectionId: string) => void;
  /**
   * Warn (via a toast) that a subtree / select-all stopped at the backend hard
   * cap, so a huge folder's batch operation is visibly partial. `count` is how
   * many keys were returned.
   */
  noteTruncatedSubtree: (connectionId: string, db: number, count: number) => void;
  /** Alias for {@link resetConn}, used on connection removal. */
  forgetConn: (connectionId: string) => void;
}

export const useKeyspaceStore = create<KeyspaceState>((set, get) => {
  const patchConn = (connectionId: string, changes: Partial<ConnState>) =>
    set((state) => {
      const conn = state.conns[connectionId];
      if (!conn) {
        return state;
      }
      return {
        conns: { ...state.conns, [connectionId]: { ...conn, ...changes } },
      };
    });

  const patchDb = (connectionId: string, db: number, changes: Partial<DbEntry>) =>
    set((state) => {
      const key = dbKey(connectionId, db);
      const entry = state.dbs[key];
      if (!entry) {
        return state;
      }
      return { dbs: { ...state.dbs, [key]: { ...entry, ...changes } } };
    });

  /** Updates one cached tree level without touching the database's other state. */
  const patchLevel = (
    connectionId: string,
    db: number,
    prefix: string,
    changes: Partial<TreeLevel>,
  ) =>
    set((state) => {
      const key = dbKey(connectionId, db);
      const entry = state.dbs[key];
      const level = entry?.treeByPrefix[prefix];
      if (!entry || !level) {
        return state;
      }
      return {
        dbs: {
          ...state.dbs,
          [key]: {
            ...entry,
            treeByPrefix: {
              ...entry.treeByPrefix,
              [prefix]: { ...level, ...changes },
            },
          },
        },
      };
    });

  // Guarantees a DbEntry exists so a patch/startScan has something to update.
  const ensureDb = (connectionId: string, db: number) =>
    set((state) => {
      const key = dbKey(connectionId, db);
      if (state.dbs[key]) {
        return state;
      }
      return { dbs: { ...state.dbs, [key]: emptyDb() } };
    });

  /**
   * View refreshes that arrive while a page request is still in flight, held
   * back until that request lands. Expanding a database in flat-browse mode hit
   * this constantly: page one went out before the scan had published its index,
   * the scan settled while the request was open, and its refresh — the one
   * carrying the real keys and counts — was dropped, so the list stayed empty
   * with a (0) badge until the user rescanned by hand.
   *
   * The value records whether everything queued so far only appended a window.
   */
  const pendingView = new Map<string, boolean>();

  /** Databases with a scan of their own in flight, so one batch never overlaps another. */
  const pulling = new Set<string>();

  /**
   * Databases whose paused scan keeps going on its own. A batch bounds one round
   * trip, it is not a question for the reader: the index is what every folder
   * count on screen is made of, so a scan that stops half way leaves the tree
   * lying about how many keys a folder holds. Opening a database starts the
   * catch-up and it runs batch after batch until the index is whole.
   */
  const catchingUp = new Set<string>();

  /** How many keys each database's catch-up asks for per batch. */
  const batchSizes = new Map<string, number | undefined>();

  /** Next figure at which each database's catch-up stops to ask the reader. */
  const guardCeilings = new Map<string, number>();

  /**
   * Connections whose guard is off for the rest of this run: their catch-ups
   * are not stopped by it. Cleared when the connection goes away.
   */
  const quietNow = new Set<string>();

  /** Connections whose guard was turned off for good; reloaded at start-up. */
  const quietForever = new Set<string>(readQuietGuards());

  /** Next row count at which each flat window stops to ask the reader. */
  const listCeilings = new Map<string, number>();

  /** Next child count at which each tree level stops to ask the reader. */
  const levelCeilings = new Map<string, number>();

  /** The row count at which one database's flat window stops paging itself. */
  const ceilingOfRows = (connectionId: string, db: number) =>
    listCeilings.get(dbKey(connectionId, db)) ?? LIST_GUARD;

  const queueView = (connectionId: string, db: number, append: boolean) => {
    const key = dbKey(connectionId, db);
    const queued = pendingView.get(key);
    // A full refresh outranks a queued "load more": the window it replaces has
    // to be re-read from offset zero either way.
    pendingView.set(key, queued === undefined ? append : queued && append);
  };

  /** Re-runs the held-back refresh once the in-flight page is settled. */
  const drainView = async (connectionId: string, db: number) => {
    const key = dbKey(connectionId, db);
    const append = pendingView.get(key);
    if (append === undefined) {
      return;
    }
    pendingView.delete(key);
    // Routed through applyView so the current filters pick list vs search.
    await get().applyView(connectionId, db, append);
  };

  /**
   * Whether a database is browsing a type-filtered result as a tree. Its levels
   * come from the loaded rows, not the name-only index, so the backend tree
   * endpoint must never overwrite them.
   */
  const localTypeTree = (connectionId: string, entry: DbEntry | undefined) =>
    entry?.filterType != null && get().conns[connectionId]?.flatView !== true;

  /** Rebuilds every level from the type-filtered rows the search has loaded. */
  const buildLocalTree = (connectionId: string, db: number) => {
    const entry = get().dbs[dbKey(connectionId, db)];
    if (!entry) {
      return;
    }
    const delimiter = entry.treeDelimiter || ':';
    patchDb(connectionId, db, {
      treeByPrefix: buildTreeFromRows(entry.rows, delimiter, !entry.searchExhausted),
      treeDelimiter: delimiter,
    });
  };

  /**
   * Fetches one tree level. `loading` false is a silent refresh: it keeps the
   * current nodes on screen instead of surfacing the per-level placeholder,
   * which live updates use so open folders never flicker.
   */
  const fetchTreeLevel = async (
    connectionId: string,
    db: number,
    prefix: string,
    delimiter: string,
    loading: boolean,
  ) => {
    ensureDb(connectionId, db);
    const entry = get().dbs[dbKey(connectionId, db)];
    if (!entry || (loading && entry.treeLoading) || localTypeTree(connectionId, entry)) {
      return;
    }
    if (loading) {
      patchDb(connectionId, db, { treeLoading: true });
    }
    try {
      // A silent refresh asks for as many rows as the level already shows, so an
      // open folder never collapses back to its first page under the reader.
      // Bounded, because a level a reader paged through by the thousand is not
      // worth re-reading whole on every batch.
      const current = entry.treeByPrefix[prefix];
      const shown = Math.max(current?.loaded ?? 0, TREE_LEVEL_PAGE);
      const limit = loading ? TREE_LEVEL_PAGE : Math.min(shown, TREE_LEVEL_PAGE * 4);
      // The level carries this database's term, so a filtered tree is a view of
      // the index itself: a folder counts its real matching descendants instead
      // of the pages the client happens to hold.
      const filter = treeFilterOf(entry);
      const page = await api.keyspaceTree(
        connectionId,
        db,
        prefix,
        delimiter,
        0,
        limit,
        filter ?? undefined,
      );
      const fresh = get().dbs[dbKey(connectionId, db)];
      if (!fresh) {
        return;
      }
      patchDb(connectionId, db, {
        treeByPrefix: {
          ...fresh.treeByPrefix,
          [prefix]: {
            nodes: page.nodes,
            hasMore: page.hasMore,
            loaded: page.nodes.length,
            // A refresh must not quietly lift a question the reader has not
            // answered yet; a reload that rebuilds the level from its first
            // page leaves nothing left to ask about.
            held: loading ? false : current?.held === true,
          },
        },
        treeDelimiter: delimiter,
        // The root level also states how many keys the term keeps across the
        // whole index: the figure the database row and the view header show.
        ...(prefix === '' && filter ? { total: page.total ?? null } : {}),
        ...(loading ? { treeLoading: false } : {}),
      });
      patchConn(connectionId, { error: null });
    } catch (error) {
      if (loading) {
        patchDb(connectionId, db, { treeLoading: false });
      }
      patchConn(connectionId, { error: toIpcError(error).message });
    }
  };

  /**
   * Appends the next page of one already-loaded level. Guarded by `treeLoading`
   * so a double click (or a slow round trip) never overlaps two page fetches.
   */
  const loadMoreLevel = async (
    connectionId: string,
    db: number,
    prefix: string,
    delimiter: string,
  ) => {
    const entry = get().dbs[dbKey(connectionId, db)];
    if (!entry) {
      return;
    }
    // A type-filtered tree pages its shared key window; more rows reshape every
    // level, so rebuild rather than appending a single backend level.
    if (localTypeTree(connectionId, entry)) {
      await get().searchKeys(connectionId, db, true);
      buildLocalTree(connectionId, db);
      return;
    }
    const level = entry.treeByPrefix[prefix];
    if (!level || !level.hasMore || entry.treeLoading || level.held) {
      return;
    }
    // Past the guard the level waits for the reader: a folder holding a hundred
    // thousand children is already far more rows than anyone reads through.
    const ceiling = levelCeilings.get(levelKey(connectionId, db, prefix)) ?? LEVEL_GUARD;
    if (level.loaded >= ceiling) {
      patchLevel(connectionId, db, prefix, { held: true });
      return;
    }
    patchDb(connectionId, db, { treeLoading: true });
    try {
      const page = await api.keyspaceTree(
        connectionId,
        db,
        prefix,
        delimiter,
        level.loaded,
        TREE_LEVEL_PAGE,
        treeFilterOf(entry) ?? undefined,
      );
      const fresh = get().dbs[dbKey(connectionId, db)];
      const current = fresh?.treeByPrefix[prefix];
      if (!fresh || !current) {
        return;
      }
      patchDb(connectionId, db, {
        treeByPrefix: {
          ...fresh.treeByPrefix,
          [prefix]: {
            nodes: [...current.nodes, ...page.nodes],
            hasMore: page.hasMore,
            loaded: current.loaded + page.nodes.length,
            held: false,
          },
        },
        treeLoading: false,
      });
      patchConn(connectionId, { error: null });
    } catch (error) {
      patchDb(connectionId, db, { treeLoading: false });
      patchConn(connectionId, { error: toIpcError(error).message });
    }
  };

  /**
   * Re-reads every cached tree level against the current index. A scan that
   * keeps growing the index behind an open tree only shows up this way: the
   * level rows are unchanged, but the folder counts they carry are stale until
   * the level is asked again.
   */
  const refillLevels = async (connectionId: string, db: number, delimiter: string) => {
    // A filtered level costs a walk of the whole index, so a mid-scan refill
    // would pay that again for every batch. The settle reloads the view instead,
    // which is when the counts it carries are final anyway.
    if (treeFilterOf(get().dbs[dbKey(connectionId, db)])) {
      return;
    }
    const levels = Object.keys(get().dbs[dbKey(connectionId, db)]?.treeByPrefix ?? {});
    for (const prefix of levels) {
      // A refresh re-reads at most a couple of pages, which would throw away
      // the wide level the reader asked to keep and put its question back.
      if (get().dbs[dbKey(connectionId, db)]?.treeByPrefix[prefix]?.held) {
        continue;
      }
      await fetchTreeLevel(connectionId, db, prefix, delimiter, false);
    }
  };

  /**
   * Re-reads the tree the reader is actually looking at: the root level plus
   * every folder left open. A newly committed term is a different view of the
   * index — the levels cached under the old one are dropped by the filter
   * setters — so these are the only levels worth asking for again.
   */
  const reloadTree = async (connectionId: string, db: number) => {
    const entry = get().dbs[dbKey(connectionId, db)];
    const delimiter = entry?.treeDelimiter ?? ':';
    const prefixes = ['', ...(entry?.expanded ?? []).map((prefix) => `${prefix}${delimiter}`)];
    for (const prefix of prefixes) {
      await fetchTreeLevel(connectionId, db, prefix, delimiter, true);
    }
  };

  /**
   * Settles one continued batch. A continuation keeps the status `paused` (the
   * backend only flips to `scanning` for a scan that starts over), so no
   * terminal transition ever marks it the way a fresh scan's settle is marked:
   * the command that pulled the batch has to close it out here. The window the
   * reader is on keeps its rows — rebuilding page one would throw them back to
   * the top — and both the size it pages against and the open tree levels
   * follow the larger index, so folder counts climb instead of freezing at the
   * first batch.
   */
  const settleBatch = async (connectionId: string, db: number, progress: IndexProgress) => {
    const entry = get().dbs[dbKey(connectionId, db)];
    patchDb(connectionId, db, { progress });
    if (!entry || progress.status === 'cancelled') {
      return;
    }
    if (entry.rows.length > 0 && !hasFilter(entry)) {
      patchDb(connectionId, db, { total: progress.scanned });
    }
    await refillLevels(connectionId, db, entry.treeDelimiter ?? ':');
  };

  /** Pulls the next batch of a database that is catching up, if it still has one. */
  const catchUp = (connectionId: string, db: number) => {
    const key = dbKey(connectionId, db);
    if (!catchingUp.has(key) || get().dbs[key]?.progress.status !== 'paused') {
      return;
    }
    // Past the guard nothing more is asked of the backend: the index it would
    // keep growing is what costs the memory. The scan stays `paused` with its
    // cursor saved, so the reader's answer continues it rather than restarting.
    const scanned = get().dbs[key]?.progress.scanned ?? 0;
    const quiet = quietNow.has(connectionId) || quietForever.has(connectionId);
    if (!quiet && scanned >= (guardCeilings.get(key) ?? SCAN_GUARD)) {
      catchingUp.delete(key);
      // The next figure is raised as the question is put, not when it is
      // answered: "stop here" also answers it, and carrying on later must not
      // walk into the same count and stop there again.
      guardCeilings.set(key, Math.max(scanned * 2, SCAN_GUARD));
      // Opening a database again re-arms the catch-up and reaches this line
      // with the question already on screen; re-setting it would repaint the
      // entry for nothing.
      if (get().dbs[key]?.guard !== scanned) {
        patchDb(connectionId, db, { guard: scanned });
      }
      return;
    }
    void get().scanMore(connectionId, db, batchSizes.get(key));
  };

  /**
   * Picks a scan back up after the reader opened its database, unless they
   * stopped it by hand or the guard is still asking. Those two are answered at
   * the ring beside the bar and nowhere else: a click on a database, a folder
   * or a key must never read as "continue", or the index would grow behind a
   * ring that goes on saying "paused".
   */
  const rearmScan = (connectionId: string, db: number) => {
    const key = dbKey(connectionId, db);
    const entry = get().dbs[key];
    if (entry?.suspended || entry?.guard !== null) {
      return;
    }
    catchingUp.add(key);
    catchUp(connectionId, db);
  };

  /**
   * Picks a stopped scan up where it left off. Every answer to the guard ends
   * here — continuing at the question, at the ring, or with the question turned
   * off — because in all three cases the cursor is still with the backend.
   */
  const continueScan = (connectionId: string, db: number) => {
    patchDb(connectionId, db, { guard: null, suspended: false });
    catchingUp.add(dbKey(connectionId, db));
    catchUp(connectionId, db);
  };

  /**
   * Opens a folder, and keeps opening while the only thing under it is another
   * folder. A delimiter hierarchy is often one long chain — `api_cache` ›
   * `function` › … › `cache` — where every level holds a single child, so making
   * the reader click each one adds nothing but clicks. The walk stops at the
   * first level that forks, ends in a key, or still has pages to fetch: the next
   * click always shows something new.
   */
  const openNodeChain = async (
    connectionId: string,
    db: number,
    node: TreeNodeView,
    delimiter: string,
  ) => {
    let prefix = node.prefix;
    let keyed = node.isKey;
    for (let step = 0; step < AUTO_OPEN_DEPTH; step += 1) {
      const entry = get().dbs[dbKey(connectionId, db)];
      if (!entry) {
        return;
      }
      patchDb(connectionId, db, {
        expanded: entry.expanded.includes(prefix) ? entry.expanded : [...entry.expanded, prefix],
      });
      // A folder that is also a key is itself the content the reader came for;
      // what hangs under it is no longer an unavoidable step.
      if (keyed) {
        return;
      }
      const level = `${prefix}${delimiter}`;
      if (!entry.treeByPrefix[level]) {
        await get().loadTree(connectionId, db, level, delimiter);
      }
      const page = get().dbs[dbKey(connectionId, db)]?.treeByPrefix[level];
      if (!page || page.hasMore || page.nodes.length !== 1) {
        return;
      }
      const only = page.nodes[0]!;
      // A lone key is the end of the chain: it is not a folder to open.
      if (only.isKey && only.keyCount === 1) {
        return;
      }
      prefix = only.prefix;
      keyed = only.isKey;
    }
  };

  const dropConn = (connectionId: string) =>
    set((state) => {
      const { [connectionId]: _conn, ...conns } = state.conns;
      const { [connectionId]: _size, ...dbSizes } = state.dbSizes;
      const prefix = `${connectionId}:`;
      for (const key of pendingView.keys()) {
        if (key.startsWith(prefix)) {
          pendingView.delete(key);
        }
      }
      for (const key of pulling) {
        if (key.startsWith(prefix)) {
          pulling.delete(key);
        }
      }
      for (const key of catchingUp) {
        if (key.startsWith(prefix)) {
          catchingUp.delete(key);
        }
      }
      for (const key of batchSizes.keys()) {
        if (key.startsWith(prefix)) {
          batchSizes.delete(key);
        }
      }
      for (const key of guardCeilings.keys()) {
        if (key.startsWith(prefix)) {
          guardCeilings.delete(key);
        }
      }
      for (const key of listCeilings.keys()) {
        if (key.startsWith(prefix)) {
          listCeilings.delete(key);
        }
      }
      for (const key of levelCeilings.keys()) {
        if (key.startsWith(prefix)) {
          levelCeilings.delete(key);
        }
      }
      quietNow.delete(connectionId);
      const dbs: Record<string, DbEntry> = {};
      for (const [key, entry] of Object.entries(state.dbs)) {
        if (!key.startsWith(prefix)) {
          dbs[key] = entry;
        }
      }
      return { conns, dbs, dbSizes };
    });

  return {
    conns: {},
    dbs: {},
    dbSizes: {},
    ensureConn: (connectionId, defaultDb) =>
      set((state) => {
        if (state.conns[connectionId]) {
          return state;
        }
        const key = dbKey(connectionId, defaultDb);
        return {
          conns: {
            ...state.conns,
            [connectionId]: {
              activeDb: defaultDb,
              selectedKey: null,
              focusedRow: null,
              // No database is expanded on connect; the user opens one to browse.
              expandedDbs: [],
              flatView: false,
              error: null,
            },
          },
          dbs: { ...state.dbs, [key]: state.dbs[key] ?? emptyDb() },
        };
      }),
    loadDbSizes: async (connectionId) => {
      try {
        const sizes = await api.keyspaceDbSizes(connectionId);
        const map: Record<number, number> = {};
        for (const { db, keys } of sizes) {
          map[db] = keys;
        }
        set((state) => ({
          dbSizes: { ...state.dbSizes, [connectionId]: map },
        }));
      } catch {
        // A missing count is non-fatal; the list simply shows no badge for it.
      }
    },
    setActiveDb: (connectionId, db) => {
      ensureDb(connectionId, db);
      set((state) => {
        const conn = state.conns[connectionId];
        if (!conn) {
          return state;
        }
        const expandedDbs = conn.expandedDbs.includes(db)
          ? conn.expandedDbs
          : [...conn.expandedDbs, db];
        return {
          conns: {
            ...state.conns,
            [connectionId]: { ...conn, activeDb: db, expandedDbs },
          },
        };
      });
      // Switching to a database opens it, and an index left half read is what
      // the tree would keep showing: pick its scan back up, unless the reader
      // stopped it.
      rearmScan(connectionId, db);
    },
    setFlatView: (connectionId, flat) => {
      const conn = get().conns[connectionId];
      if (!conn || conn.flatView === flat) {
        return;
      }
      set((state) => ({
        conns: {
          ...state.conns,
          [connectionId]: { ...conn, flatView: flat },
        },
      }));
      // A connection can change its view while a type filter is on. Rebuild the
      // local levels for tree browsing, and drop them for flat so a switch back
      // never resurrects an earlier filter's shape.
      const prefix = `${connectionId}:`;
      for (const [key, entry] of Object.entries(get().dbs)) {
        if (!key.startsWith(prefix) || entry.filterType == null) {
          continue;
        }
        const db = Number(key.slice(prefix.length));
        patchDb(connectionId, db, {
          treeByPrefix: flat ? {} : buildTreeFromRows(entry.rows, entry.treeDelimiter || ':', !entry.searchExhausted),
        });
      }
    },
    toggleDb: (connectionId, db) => {
      ensureDb(connectionId, db);
      set((state) => {
        const conn = state.conns[connectionId];
        if (!conn) {
          return state;
        }
        const expandedDbs = conn.expandedDbs.includes(db)
          ? conn.expandedDbs.filter((item) => item !== db)
          : [...conn.expandedDbs, db];
        return {
          conns: { ...state.conns, [connectionId]: { ...conn, expandedDbs } },
        };
      });
      const key = dbKey(connectionId, db);
      if (get().conns[connectionId]?.expandedDbs.includes(db)) {
        // Opening a database that was left half indexed picks the scan up where
        // it stopped: what is on screen is a partial index until it is whole.
        rearmScan(connectionId, db);
      } else {
        // Collapsing one ends its catch-up; nothing on screen is counting it.
        catchingUp.delete(key);
      }
    },
    startScan: async (connectionId, db, keepLayout = false, limit) => {
      // Every scan the browser starts is a catch-up: it runs to the end of the
      // keyspace on its own, one batch at a time.
      catchingUp.add(dbKey(connectionId, db));
      batchSizes.set(dbKey(connectionId, db), limit);
      // A scan that starts over answers the guard's question for good, so the
      // figure it asks at begins at its opening size again.
      guardCeilings.delete(dbKey(connectionId, db));
      // A plain rescan invalidates that database's page window and every loaded
      // tree level up front, synchronously, so a scan that finishes before the
      // invoke resolves can never have its rows wiped by a late reset here.
      // A keep-layout refresh (live updates) leaves the current window and tree
      // on screen until the new index is published, then rewrites them in place.
      set((state) => {
        const key = dbKey(connectionId, db);
        const conn = state.conns[connectionId];
        const previous = state.dbs[key];
        const nextEntry: DbEntry = keepLayout
          ? {
              ...(previous ?? emptyDb()),
              scanRequestedFor: db,
              progress: idleProgress(),
              guard: null,
              rowsHeld: null,
              suspended: false,
              loadingRows: false,
              treeLoading: false,
            }
          : {
              // A manual rescan rebuilds the index, window and tree, but it is not
              // a request to forget how this database was being filtered — the
              // filter row survives it, as it always did when it lived on the
              // connection.
              ...emptyDb(),
              ...filtersOf(previous),
              scanRequestedFor: db,
            };
        const next: Record<string, DbEntry> = {
          ...state.dbs,
          [key]: nextEntry,
        };
        // A manual rescan drops a selection / highlight that pointed at this
        // database; a live refresh keeps inspecting the same key.
        let conns = state.conns;
        if (!keepLayout && conn && (conn.selectedKey?.db === db || conn.focusedRow?.db === db)) {
          conns = {
            ...conns,
            [connectionId]: {
              ...conn,
              selectedKey: conn.selectedKey?.db === db ? null : conn.selectedKey,
              focusedRow: conn.focusedRow?.db === db ? null : conn.focusedRow,
            },
          };
        }
        return { dbs: next, conns };
      });
      patchConn(connectionId, { error: null });
      try {
        const progress = await api.keyspaceScan(connectionId, db, limit ?? DEFAULT_SCAN_BATCH);
        // The returned snapshot is only the scan's starting state. Progress is
        // authoritative from `keyspace://progress` events; seed it here solely
        // when no event has landed yet, so a fast scan's terminal event is not
        // clobbered back to "scanning" by this stale invoke result.
        const current = get().dbs[dbKey(connectionId, db)];
        if (!current || current.progress.status === 'idle') {
          patchDb(connectionId, db, { progress });
        }
      } catch (error) {
        catchingUp.delete(dbKey(connectionId, db));
        patchConn(connectionId, { error: toIpcError(error).message });
      }
    },
    scanMore: async (connectionId, db, limit) => {
      const key = dbKey(connectionId, db);
      // One batch at a time: the end signal can re-arm before the last one has
      // landed, and two overlapping batches would sweep the same slice twice.
      if (pulling.has(key)) {
        return;
      }
      pulling.add(key);
      catchingUp.add(key);
      if (limit !== undefined) {
        batchSizes.set(key, limit);
      }
      const before = get().dbs[key]?.progress.scanned ?? 0;
      patchConn(connectionId, { error: null });
      let settled: IndexProgress | null = null;
      try {
        settled = await api.keyspaceScanMore(connectionId, db, limit ?? DEFAULT_SCAN_BATCH);
      } catch (error) {
        catchingUp.delete(key);
        patchConn(connectionId, { error: toIpcError(error).message });
      } finally {
        // Released before the batch is published: landing it re-arms what reads
        // the next one, and that has to be allowed to start right away.
        pulling.delete(key);
      }
      const current = get().dbs[key];
      if (!settled || !current || current.progress.status === 'scanning') {
        return;
      }
      await settleBatch(connectionId, db, settled);
      if (settled.status === 'paused' && settled.scanned <= before) {
        // A batch that read nothing new twice running cannot be moving forward;
        // stop instead of spinning on the same slice.
        catchingUp.delete(key);
        return;
      }
      catchUp(connectionId, db);
    },
    scanAll: async (connectionId, db) => {
      const key = dbKey(connectionId, db);
      if (pulling.has(key)) {
        return;
      }
      pulling.add(key);
      patchConn(connectionId, { error: null });
      let settled: IndexProgress | null = null;
      try {
        settled = await api.keyspaceScanAll(connectionId, db);
      } catch (error) {
        patchConn(connectionId, { error: toIpcError(error).message });
      } finally {
        pulling.delete(key);
      }
      const current = get().dbs[key];
      if (settled && current && current.progress.status !== 'scanning') {
        await settleBatch(connectionId, db, settled);
      }
    },
    cancelScan: async (connectionId, db) => {
      catchingUp.delete(dbKey(connectionId, db));
      try {
        await api.keyspaceCancel(connectionId, db);
      } catch (error) {
        patchConn(connectionId, { error: toIpcError(error).message });
      }
    },
    resumeScan: (connectionId, db) => {
      // Either answer to the guard carries on from here: the figure it asks at
      // next was already raised when the question was put, so a reader who
      // stopped there and comes back does not meet the same question again.
      continueScan(connectionId, db);
    },
    resumeScanQuietly: (connectionId, db, forever = false) => {
      if (forever) {
        quietForever.add(connectionId);
        persistQuietGuards(quietForever);
      } else {
        quietNow.add(connectionId);
      }
      continueScan(connectionId, db);
    },
    pauseScan: (connectionId, db) => {
      // Nothing is being read once the catch-up is dropped, so leaving the scan
      // alone is what "pause" means here: it stays `paused` at the backend with
      // its cursor saved, and no cancel is sent (that would retire the index).
      catchingUp.delete(dbKey(connectionId, db));
      patchDb(connectionId, db, { guard: null, suspended: true });
    },
    resumeRows: (connectionId, db) => {
      const key = dbKey(connectionId, db);
      const loaded = get().dbs[key]?.rows.length ?? 0;
      // Doubling means a reader who keeps going is asked again only when the
      // window has grown by as much again, never at every page.
      listCeilings.set(key, Math.max(loaded * 2, LIST_GUARD));
      patchDb(connectionId, db, { rowsHeld: null });
      void get().applyView(connectionId, db, true);
    },
    flush: async (connectionId, db) => {
      try {
        await api.keyspaceFlush(connectionId, db);
        // The backend dropped the index together with the keys; rebuild it from
        // the now-empty database so the browser settles on zero keys.
        await get().startScan(connectionId, db);
        await get().loadDbSizes(connectionId);
        return true;
      } catch (error) {
        patchConn(connectionId, { error: toIpcError(error).message });
        return false;
      }
    },
    applyProgress: async (connectionId, db, progress, delimiter = ':') => {
      // Only route progress for a live connection; unknown ids are ignored.
      if (!get().conns[connectionId]) {
        return;
      }
      ensureDb(connectionId, db);
      const entry = get().dbs[dbKey(connectionId, db)];
      if (!entry) {
        return;
      }
      patchDb(connectionId, db, { progress });
      const wasTerminal = TERMINAL.includes(entry.progress.status);
      const isTerminal = TERMINAL.includes(progress.status);
      // Refresh once when the scan settles, and keep live counts flowing in.
      if (isTerminal && !wasTerminal) {
        await get().applyView(connectionId, db);
        // A keep-layout refresh preserved the open tree; refill every cached
        // level from the fresh index so folders update in place instead of
        // collapsing. Manual rescans have no cached levels, so this is a no-op.
        await refillLevels(connectionId, db, delimiter);
        // A scan started here settles through this stream, not through
        // `scanMore`: a paused one hands the next batch straight back.
        if (progress.status === 'cancelled') {
          catchingUp.delete(dbKey(connectionId, db));
        } else {
          catchUp(connectionId, db);
        }
      }
    },
    loadRows: async (connectionId, db, append = false) => {
      ensureDb(connectionId, db);
      const entry = get().dbs[dbKey(connectionId, db)];
      const conn = get().conns[connectionId];
      if (!entry || !conn) {
        return;
      }
      if (entry.loadingRows) {
        queueView(connectionId, db, append);
        return;
      }
      if (append && entry.rows.length >= ceilingOfRows(connectionId, db)) {
        // The window has grown as far as its guard allows: the next page is the
        // reader's call, not the end-of-list signal's.
        if (entry.rowsHeld !== entry.rows.length) {
          patchDb(connectionId, db, { rowsHeld: entry.rows.length });
        }
        return;
      }
      patchDb(connectionId, db, { loadingRows: true });
      try {
        const offset = append ? entry.rows.length : 0;
        const filters = filtersOf(entry);
        const page = await api.keyspaceList(
          connectionId,
          db,
          keyQuery(filters.search, offset, false, {
            type: filters.filterType,
            exact: filters.exact,
          }),
        );
        const fresh = get().dbs[dbKey(connectionId, db)];
        patchDb(connectionId, db, {
          rows: append ? [...fresh.rows, ...page.items] : page.items,
          total: page.total,
          // A fresh first page is a new window, so any question about the old
          // one's size is gone.
          ...(append ? {} : { rowsHeld: null }),
          // Adopt the key counts the list response carries, and only those: the
          // status itself belongs to the `keyspace://progress` event stream,
          // whose terminal-transition check drives the refresh below. The stream
          // falls silent once a scan settles, so without this a batch delete left
          // the badge counting keys that no longer existed — and the bulk "select
          // all" compares its selection against that number, so it could never
          // settle into its checked state.
          progress: {
            ...fresh.progress,
            scanned: page.progress.scanned,
            total: page.progress.total,
          },
          loadingRows: false,
        });
        patchConn(connectionId, { error: null });
      } catch (error) {
        patchDb(connectionId, db, { loadingRows: false });
        patchConn(connectionId, { error: toIpcError(error).message });
      } finally {
        await drainView(connectionId, db);
      }
    },
    searchKeys: async (connectionId, db, append = false) => {
      ensureDb(connectionId, db);
      const entry = get().dbs[dbKey(connectionId, db)];
      const conn = get().conns[connectionId];
      if (!entry || !conn) {
        return;
      }
      if (entry.loadingRows) {
        queueView(connectionId, db, append);
        return;
      }
      if (append && entry.rows.length >= ceilingOfRows(connectionId, db)) {
        // Same guard as the browse window: a search's hits are rows too.
        if (entry.rowsHeld !== entry.rows.length) {
          patchDb(connectionId, db, { rowsHeld: entry.rows.length });
        }
        return;
      }
      const { search, filterType, exact, glob } = filtersOf(entry);
      const pattern = search.trim();
      // A fresh search clears the window and starts the cursor at zero; append
      // continues from the saved cursor toward the same page target.
      patchDb(connectionId, db, {
        loadingRows: true,
        ...(append
          ? {}
          : {
              rows: [],
              total: null,
              searchCursor: null,
              searchExhausted: false,
              rowsHeld: null,
            }),
      });
      let cursor = append ? (entry.searchCursor ?? 0) : 0;
      let collected: KeySummary[] = [];
      let exhausted = append ? false : false;
      let steps = 0;
      try {
        do {
          const page = await api.keyspaceSearch(
            connectionId,
            db,
            pattern,
            filterType,
            cursor,
            SEARCH_SCAN_COUNT,
            exact,
            glob,
          );
          collected = collected.concat(page.items);
          cursor = page.cursor;
          exhausted = page.exhausted;
          steps += 1;
        } while (!exhausted && collected.length < SEARCH_PAGE && steps < SEARCH_MAX_STEPS);
        const fresh = get().dbs[dbKey(connectionId, db)];
        const rows = append ? [...fresh.rows, ...collected] : collected;
        patchDb(connectionId, db, {
          rows,
          // Only an exhausted cursor proves the match set is complete; before
          // that the count is unknown, so the UI shows "N+" rather than a wrong
          // aggregate.
          total: exhausted ? rows.length : null,
          searchCursor: cursor,
          searchExhausted: exhausted,
          loadingRows: false,
        });
        patchConn(connectionId, { error: null });
      } catch (error) {
        patchDb(connectionId, db, { loadingRows: false });
        patchConn(connectionId, { error: toIpcError(error).message });
      } finally {
        await drainView(connectionId, db);
      }
    },
    applyView: async (connectionId, db, append = false) => {
      const entry = get().dbs[dbKey(connectionId, db)];
      // Read against this database's own filters, never the connection's.
      const filters = filtersOf(entry);
      if (filters.filterType !== null) {
        // The name-only index cannot shape a type-narrowed tree, so the rows
        // from a server-side search are grouped locally for tree connections.
        await get().searchKeys(connectionId, db, append);
        if (get().conns[connectionId]?.flatView !== true) {
          buildLocalTree(connectionId, db);
        }
        return;
      }
      if (filters.search.trim().length > 0) {
        // A term is a view of the index: the tree carries it — folder counts
        // included — while a flat list answers it with rows.
        if (get().conns[connectionId]?.flatView) {
          await get().searchKeys(connectionId, db, append);
        } else {
          await reloadTree(connectionId, db);
        }
        return;
      }
      await get().loadRows(connectionId, db, append);
    },
    refreshAfterWrite: async (connectionId, db) => {
      await get().applyView(connectionId, db);
      // Refill every cached level silently (loading=false keeps the nodes on
      // screen), so a write's new or removed keys surface inside already-open
      // folders rather than forcing a collapse-and-reexpand; then the counts.
      // A term is carried by each level request, so the view reload above —
      // which re-reads the root and every open folder — already did that work.
      const entry = get().dbs[dbKey(connectionId, db)];
      const delimiter = entry?.treeDelimiter ?? ':';
      if (!treeFilterOf(entry)) {
        for (const prefix of Object.keys(entry?.treeByPrefix ?? {})) {
          // A held level is re-read at most a couple of pages, which would throw
          // away the wide level the reader asked to keep; its counts catch up on
          // the next refresh that is not held.
          if (get().dbs[dbKey(connectionId, db)]?.treeByPrefix[prefix]?.held) {
            continue;
          }
          await fetchTreeLevel(connectionId, db, prefix, delimiter, false);
        }
      }
      await get().loadDbSizes(connectionId);
    },
    applyRemoteChange: async (change) => {
      const entry = get().dbs[dbKey(change.id, change.db)];
      if (!entry) {
        return;
      }
      if (change.kind !== 'added') {
        // Both names: a rename leaves one behind, and neither may stay
        // clickable for the round trip the refresh below takes.
        const gone = new Set(change.from ? [change.from, change.key] : [change.key]);
        patchDb(change.id, change.db, {
          rows: entry.rows.filter((row) => !gone.has(row.key)),
        });
      }
      // The index the write already updated is the authority for the rows,
      // the open folders and the counts, so one re-read settles all three.
      await get().refreshAfterWrite(change.id, change.db);
    },
    setSearch: (connectionId, db, search) => {
      ensureDb(connectionId, db);
      const entry = get().dbs[dbKey(connectionId, db)];
      const changed = (entry?.search ?? '') !== search;
      patchDb(connectionId, db, {
        search,
        // A newly committed term describes a different set of keys than the
        // levels already cached, so those levels are dropped: the tree under
        // the old term must never stand in for the new one's counts. The open
        // folders go with them — the shape they held belongs to the old view.
        ...(changed ? { treeByPrefix: {}, expanded: [], total: null, rowsHeld: null } : {}),
      });
    },
    seedDefaultFilter: (connectionId, db, pattern) => {
      const trimmed = pattern.trim();
      // `*` matches every key, which is the tree an unfiltered database already
      // shows, and a database the user filtered keeps the terms they chose.
      if (!trimmed || trimmed === '*' || hasFilter(get().dbs[dbKey(connectionId, db)])) {
        return false;
      }
      ensureDb(connectionId, db);
      // A default pattern is a complete glob, so it lands in pattern mode; the
      // type pill and whole-name matching belong to the search reading instead.
      patchDb(connectionId, db, {
        search: trimmed,
        filterType: null,
        exact: false,
        glob: true,
      });
      return true;
    },
    setFilters: (connectionId, db, filterType, exact, glob) => {
      ensureDb(connectionId, db);
      const entry = get().dbs[dbKey(connectionId, db)];
      // `exact` and `glob` only say how a committed term is read: with an empty
      // field they name nothing yet, so flipping them leaves the view — and the
      // levels cached for it — as it stands. Switching mode is not a new view.
      const reading = (entry?.search.trim().length ?? 0) > 0;
      const changed =
        !entry ||
        entry.filterType !== filterType ||
        (reading && (entry.exact !== exact || entry.glob !== glob));
      patchDb(connectionId, db, {
        filterType,
        exact,
        glob,
        // Same reason as `setSearch`: the cached levels belong to the terms
        // that fetched them.
        ...(changed ? { treeByPrefix: {}, expanded: [], total: null, rowsHeld: null } : {}),
      });
    },
    selectKey: (connectionId, db, key) => {
      get().setActiveDb(connectionId, db);
      patchConn(connectionId, {
        selectedKey: key === null ? null : { db, key },
        focusedRow: key === null ? null : { db, id: `key:${key}` },
      });
    },
    focusRow: (connectionId, db, row) => {
      get().setActiveDb(connectionId, db);
      patchConn(connectionId, {
        focusedRow: row === null ? null : { db, id: row },
      });
    },
    loadTree: async (connectionId, db, prefix, delimiter) =>
      fetchTreeLevel(connectionId, db, prefix, delimiter, true),
    loadMoreNode: async (connectionId, db, prefix, delimiter) =>
      loadMoreLevel(connectionId, db, prefix, delimiter),
    resumeNode: async (connectionId, db, prefix, delimiter) => {
      const loaded = get().dbs[dbKey(connectionId, db)]?.treeByPrefix[prefix]?.loaded ?? 0;
      levelCeilings.set(levelKey(connectionId, db, prefix), Math.max(loaded * 2, LEVEL_GUARD));
      patchLevel(connectionId, db, prefix, { held: false });
      await loadMoreLevel(connectionId, db, prefix, delimiter);
    },
    refreshNode: async (connectionId, db, prefix, delimiter) => {
      const key = dbKey(connectionId, db);
      if (!get().dbs[key]) {
        return;
      }
      // The node itself is listed by its parent level; its own children only
      // need re-fetching while the folder is open.
      const parent = parentPrefix(prefix, delimiter);
      const listing = parent === '' ? '' : `${parent}${delimiter}`;
      await fetchTreeLevel(connectionId, db, listing, delimiter, false);
      const own = `${prefix}${delimiter}`;
      if (prefix !== '' && get().dbs[key]?.treeByPrefix[own]) {
        await fetchTreeLevel(connectionId, db, own, delimiter, false);
      }
      await get().applyView(connectionId, db);
      await get().loadDbSizes(connectionId);
    },
    previewSubtree: async (connectionId, db, prefix, delimiter, ownKey) => {
      try {
        // A type-filtered tree holds only the keys its rows loaded; enumerate
        // those, so deleting a folder never reaches another type under it.
        const local = localSubtreeKeys(connectionId, db, `${prefix}${delimiter}`, ownKey);
        if (local !== null) {
          return {
            keys: local,
            truncated: !get().dbs[dbKey(connectionId, db)]?.searchExhausted,
          };
        }
        // Acting on a folder while a term is on must only touch the keys that
        // tree shows, so the same term narrows the subtree.
        const filter = treeFilterOf(get().dbs[dbKey(connectionId, db)]);
        const result = await api.keyspaceKeysUnder(
          connectionId,
          db,
          `${prefix}${delimiter}`,
          undefined,
          filter ?? undefined,
        );
        // A folder's own key joins the subtree only when it is part of the
        // unfiltered view; a filtered one counts what the term keeps.
        const keys =
          !filter && ownKey && !result.keys.includes(ownKey)
            ? [...result.keys, ownKey]
            : result.keys;
        return { keys, truncated: result.truncated };
      } catch (error) {
        patchConn(connectionId, { error: toIpcError(error).message });
        return null;
      }
    },
    deleteRows: async (connectionId, db, keys, task, quiet = false) => {
      try {
        const removed = await deleteInChunks(
          connectionId,
          db,
          keys,
          task,
          quiet ? QUIET_LIMITS : BATCH_LIMITS,
        );
        // A delete changes which keys exist, so every view of the database is
        // re-read at once: the flat list or search results, every cached tree
        // level (a folder's checkbox counts against its own level) and the
        // database key counts. Refreshing only the page window left deleted
        // keys standing in open folders.
        await get().refreshAfterWrite(connectionId, db);
        if (removed.length > 0) {
          refreshHistory();
        }
        return removed;
      } catch (error) {
        patchConn(connectionId, { error: toIpcError(error).message });
        return null;
      }
    },
    toggleNode: async (connectionId, db, node, delimiter) => {
      const entry = get().dbs[dbKey(connectionId, db)];
      if (!entry) {
        return;
      }
      if (entry.expanded.includes(node.prefix)) {
        patchDb(connectionId, db, {
          expanded: entry.expanded.filter((prefix) => prefix !== node.prefix),
        });
        return;
      }
      await openNodeChain(connectionId, db, node, delimiter);
    },
    resetConn: (connectionId) => dropConn(connectionId),
    noteTruncatedSubtree: (_connectionId, _db, count) => {
      useToastStore
        .getState()
        .push('info', i18n.t('keyspace.subtreeTruncated', { num: count.toLocaleString() }));
    },
    forgetConn: (connectionId) => dropConn(connectionId),
  };
});

/**
 * The keys a type-filtered tree actually shows under one folder, or null when
 * the database isn't browsing such a tree. The backend index stores names only,
 * so folder-wide actions must use the filtered rows the reader sees instead of
 * asking for every type under the prefix.
 */
export function localSubtreeKeys(
  connectionId: string,
  db: number,
  childPrefix: string,
  ownKey: string | null,
): string[] | null {
  const state = useKeyspaceStore.getState();
  const entry = state.dbs[dbKey(connectionId, db)];
  if (entry?.filterType == null || state.conns[connectionId]?.flatView === true) {
    return null;
  }
  return entry.rows
    .map((row) => row.key)
    .filter((key) => key.startsWith(childPrefix) || (ownKey !== null && key === ownKey));
}
