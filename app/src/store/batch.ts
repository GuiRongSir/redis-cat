import { create } from 'zustand';

import { chunkBySize, nameBytes } from '../lib/chunks';
import { api, toIpcError } from '../lib/ipc';
import { buildRenamePairs, type RenameRule } from '../lib/rename';
import {
  keyQuery,
  KEY_PAGE_SIZE,
  type BulkAction,
  type BulkProgressEvent,
  type BulkSelection,
  type BulkSettledEvent,
  type KeyRenamePair,
  type KeyType,
  type MigrationFailure,
  type MigrationMode,
  type RenameManyResult,
} from '../lib/types';
import { refreshHistory } from './history';
import { useJobsStore } from './jobs';
import { localSubtreeKeys, treeFilterOf, useKeyspaceStore } from './keyspace';
import { useInspectorStore } from './inspector';
import type { TaskRun } from './tasks';

export type BatchKind = 'delete' | 'ttl' | 'persist' | 'copy' | 'move';

/** What a batch rename leaves behind. */
export interface RenameOutcome extends RenameManyResult {
  /** Pairs the run got through; below the total when it was stopped. */
  done: number;
}

/// Stable empty selection. Zustand selectors must not allocate a fresh array
/// on every call, otherwise `?? []` returns a new reference each render and
/// trips React's "maximum update depth exceeded" guard.
export const EMPTY_KEYS: string[] = [];

/// A selection that stands for "everything the view matched", kept as the
/// filter itself rather than as the names it produced. A write started over one
/// hands the filter over instead of the list, so the names never cross the
/// bridge and no slice of them is built here.
///
/// The hand-over only pays off for a big selection (see [`SWEEP_MIN`]): a walk
/// reads the whole keyspace, so over a large database a filtered "select all"
/// that matched a few hundred names would cost far more than shipping them.
export interface SweepQuery {
  search: string;
  type: KeyType | null;
  exact: boolean;
  glob: boolean;
  /**
   * A folder ticked whole in the tree: the sweep matches `<prefix>*` and reads
   * the prefix literally. Such a selection has no name list at all — a million
   * keys stay in the index — so `expected` carries the size that stood for it.
   */
  prefix?: string | null;
  /** Ticked names the prefix does not cover, such as a folder that is also a
   *  key: the job acts on them before the walk. */
  extra?: string[];
  /** How many keys the selection covers when there are no names to count. */
  expected?: number;
}

/// From this many names on, a selection is swept on the server rather than
/// shipped. Below it the list is the cheaper side of the trade: sending it is
/// one write of a few megabytes, while a sweep walks every key in the database
/// — which for a narrow match over a large keyspace is all cost and no gain.
export const SWEEP_MIN = 100_000;

/// A bulk delete or an expiry is one job in the backend: the loop lives there,
/// and progress arrives as events. A copy is a job in every direction, since
/// both ends decide how the value travels; a move inside one connection is a job
/// too, because the source loses each name as its copy lands and that is the
/// backend's account to keep. What is left here is a rename, which still ships
/// two names per pair.
const pairBytes = (pair: KeyRenamePair) => nameBytes(pair.from) + nameBytes(pair.to);

/// Give the frame back between two chunks. Awaiting the IPC alone does not: a
/// loop of resolved promises never lets layout and paint in, which is what made
/// a long run look like the window itself had stopped responding.
function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/// Cursor step for the MATCH-mode sweep behind "select all": the same
/// `SCAN MATCH` batch the browser's filtered list walks with.
const SELECT_SCAN_BATCH = 1000;

/**
 * Read every name the current view matches — the whole database while
 * browsing, or every hit of the term and type on screen. Shared by "select
 * all" and by a delete over such a selection: both need exactly the keys the
 * reader can see, and neither may approximate them from the index.
 */
async function readMatchedKeys(
  connectionId: string,
  db: number,
  query: { search: string; type: KeyType | null; exact: boolean; glob: boolean },
): Promise<{ keys: string[]; truncated: boolean }> {
  const search = query.search.trim();
  if (search === '' && query.type === null) {
    // Plain tree browse: one index call hands back the loaded key names, the
    // whole database when the scan finished, so the selection covers exactly
    // what the tree holds rather than the window it renders.
    const result = await api.keyspaceKeysUnder(connectionId, db, '');
    return { keys: result.keys, truncated: result.truncated };
  }
  const keys: string[] = [];
  if (query.glob) {
    // MATCH mode: sweep the same `SCAN MATCH` cursor the filtered list uses,
    // so the selection is exactly the keys the pattern shows rather than an
    // index approximation of them.
    let cursor = 0;
    for (;;) {
      const page = await api.keyspaceSearch(
        connectionId,
        db,
        query.search.trim(),
        query.type,
        cursor,
        SELECT_SCAN_BATCH,
        false,
        true,
      );
      for (const item of page.items) {
        keys.push(item.key);
      }
      cursor = page.cursor;
      if (page.exhausted) {
        break;
      }
    }
    return { keys, truncated: false };
  }
  // Filtered view: page the server's filtered listing until a short page
  // signals the tail, so every match is read, not just the window.
  for (let offset = 0; ; offset += KEY_PAGE_SIZE) {
    const page = await api.keyspaceList(
      connectionId,
      db,
      keyQuery(query.search, offset, false, { type: query.type, exact: query.exact }),
    );
    for (const item of page.items) {
      keys.push(item.key);
    }
    if (page.items.length < KEY_PAGE_SIZE) {
      break;
    }
  }
  return { keys, truncated: false };
}

/**
 * The names a selection stands for when it holds none: a folder ticked whole,
 * or everything the filter matched. A delete runs key by key in this window,
 * so a sweep that kept its names in the index has to hand them over here —
 * including a folder's own key, which its prefix cannot match.
 */
async function namesOfSweep(
  connectionId: string,
  db: number,
  sweep: SweepQuery,
): Promise<string[]> {
  if (sweep.prefix != null) {
    const result = await api.keyspaceKeysUnder(
      connectionId,
      db,
      sweep.prefix,
      undefined,
      undefined,
    );
    const keys = new Set(result.keys);
    for (const name of sweep.extra ?? []) {
      keys.add(name);
    }
    return [...keys];
  }
  const read = await readMatchedKeys(connectionId, db, {
    search: sweep.search,
    type: sweep.type,
    exact: sweep.exact,
    glob: sweep.glob,
  });
  return read.keys;
}

/// The action group the batch panel shows, one at a time. A row's context
/// menu asks for one directly, so the choice lives here rather than in the
/// panel: the panel opens on whatever the last click asked for.
export type BatchSection = 'export' | 'expiry' | 'transfer' | 'rename' | 'delete';

/// Selections are scoped to one `(connection, database)` pair: batch actions
/// never mix keys across databases.
function scopeKey(connectionId: string, db: number): string {
  return `${connectionId}:${db}`;
}

/// How many keys one scope's selection covers. A folder ticked whole has no
/// names to count, so its own reported size stands in for them.
export function selectionSize(
  selected: Record<string, string[]>,
  sweeps: Record<string, SweepQuery>,
  scope: string,
): number {
  const names = selected[scope]?.length ?? 0;
  return names > 0 ? names : (sweeps[scope]?.expected ?? 0);
}

interface BatchProgress {
  running: boolean;
  done: number;
  total: number;
  affected: number;
  /**
   * The backend job this run became. `null` while the call that starts it is
   * still on its way out; only a rename has no job at all.
   */
  job: string | null;
  /** Which action just ran, so the result line can name it. */
  kind: BatchKind | null;
  /** Where the keys landed when that is another database or another
   *  connection: the browser re-reads it once the run settles. */
  target: { conn: string; db: number } | null;
  /** The run reports only its final tally: no events, so no meter to paint. */
  quiet: boolean;
  /** The run ended because the operator stopped it, not because it finished. */
  cancelled: boolean;
  /** Keys the server refused; a run with failures is not a clean success. */
  failed: number;
  failures: MigrationFailure[];
  error: string | null;
}

const idleProgress: BatchProgress = {
  running: false,
  done: 0,
  total: 0,
  affected: 0,
  job: null,
  kind: null,
  target: null,
  quiet: false,
  cancelled: false,
  failed: 0,
  failures: [],
  error: null,
};

interface BatchState {
  /** Multi-selection checkboxes, keyed by `${connection}:${db}`. */
  selected: Record<string, string[]>;
  /**
   * Selections that came from "select everything matching", keyed the same way.
   * Present means the name list is that filter's result and may be swept
   * server-side instead of shipped; gone once the list is edited by hand.
   */
  sweeps: Record<string, SweepQuery>;
  /** Which group the batch panel shows; `null` means its first one. */
  section: BatchSection | null;
  /**
   * The name the rename fields start from when the selection stands for one
   * key or one folder: a row's own key, or the path its keys share. Set by the
   * row that asked for the group; a tab click passes none.
   */
  renameSeed: string | null;
  setSection: (section: BatchSection | null, seed?: string | null) => void;
  progress: Record<string, BatchProgress>;
  toggle: (connectionId: string, db: number, key: string) => void;
  selectMany: (connectionId: string, db: number, keys: string[]) => void;
  /**
   * Merges or removes a set of already-known keys without touching the rest
   * of the selection. Used by search-tree folders, which act only on the
   * hits below them rather than the whole index subtree.
   */
  selectKeys: (connectionId: string, db: number, keys: string[], select: boolean) => void;
  /**
   * Select or deselect a whole tree subtree: fetches every key under
   * `childPrefix` and merges them into the selection. `ownKey` is the folder
   * prefix itself when it doubles as a key (`also a key` nodes), included too.
   * `subtreeSize` is what the folder itself reports: a folder too large to list
   * becomes its own prefix instead, and its names never leave the index.
   */
  selectSubtree: (
    connectionId: string,
    db: number,
    childPrefix: string,
    ownKey: string | null,
    select: boolean,
    subtreeSize?: number,
  ) => Promise<void>;
  /**
   * Select every key in the current view — the whole database while browsing,
   * or every match while a search / type filter is active — not just the page
   * the browser has loaded. Toggles off when they are all already selected.
   */
  selectAllMatching: (
    connectionId: string,
    db: number,
    query: { search: string; type: KeyType | null; exact: boolean; glob: boolean },
  ) => Promise<void>;
  clear: (connectionId: string, db: number) => void;
  /**
   * Read out the names a prefix selection stands for. A folder ticked whole
   * keeps its keys in the index — which is what lets a delete walk them
   * without a million-name list — but export, copy and rename act name by
   * name, so they ask for the list here. The prefix is kept: a delete that
   * follows still sweeps instead of shipping what was just read.
   */
  fillNames: (connectionId: string, db: number) => Promise<void>;
  /** Drops a finished run's progress so the result banner can be dismissed. */
  dismiss: (connectionId: string, db: number) => void;
  /** Takes in one `bulk://progress` event, throttled by the backend already. */
  applyProgress: (event: BulkProgressEvent) => void;
  /**
   * Takes in the one `bulk://settled` event of a job: writes its final tally,
   * then reconciles the browser the way a finished run always did.
   */
  applySettled: (event: BulkSettledEvent) => void;
  run: (
    connectionId: string,
    db: number,
    kind: BatchKind,
    options?: {
      ttlMs?: number | null;
      targetDb?: number;
      /** Where a copy goes when it is another connection than the source. */
      targetConn?: string;
      replace?: boolean;
      /** How a cross-connection copy carries each value. */
      mode?: MigrationMode;
      quiet?: boolean;
    },
  ) => Promise<void>;
  /**
   * Send one key to another database, or another connection, without reading
   * or touching the batch selection — the key inspector's own migrate dialog.
   * The run is the same job the panel would start, so it reports through the
   * same events and lands in the same task list.
   */
  migrateKey: (
    connectionId: string,
    db: number,
    key: string,
    kind: 'copy' | 'move',
    options: { targetDb: number; targetConn?: string; replace: boolean },
  ) => Promise<void>;
  /**
   * Delete the whole selection key by key, the way the tree deletes a folder:
   * one strip, one row in the task centre, and a stop that reaches the loop.
   * A prefix or "select all" sweep is read out into names first, because the
   * loop runs in this window rather than on the server. Resolves with the keys
   * it took, or null when a slice failed.
   */
  deleteSelection: (
    connectionId: string,
    db: number,
    task?: TaskRun,
    quiet?: boolean,
  ) => Promise<string[] | null>;
  /**
   * Rename a key list through a rule. The caller owns the list, so it can close
   * the window that prepared it and clear the selection at once without taking
   * the names away from the run. Returns the tally, the targets skipped as
   * already taken, and how many keys the run got through.
   */
  renameSelected: (
    connectionId: string,
    db: number,
    keys: string[],
    rule: RenameRule,
    /** How the run reports: a rename hands its tally to the corner strip once
     *  the window that asked for it has closed. */
    options?: {
      onProgress?: (done: number, renamed: number) => void;
      stopped?: () => boolean;
    },
  ) => Promise<RenameOutcome>;
  cancel: (connectionId: string, db: number) => void;
  /** Drops selections/progress for every database of one connection. */
  forget: (connectionId: string) => void;
}

// Cancel requests are tracked outside the store so a running loop observes
// them immediately without re-subscribing.
const cancelled = new Set<string>();

/// Scopes with a loop still in flight. A stop request must not release the
/// scope: the chunk already sent is still being written, and a second run
/// started on top of it would interleave two walks over one selection.
const inFlight = new Set<string>();

/// A run the key inspector's own migrate dialog started over one key. It
/// reports through the same `bulk://` events, but the key it carries was never
/// part of the batch selection: settling it reconciles the browser without
/// clearing checkboxes a panel run owns.
interface DetachedRun {
  connectionId: string;
  db: number;
  key: string;
  kind: 'copy' | 'move';
  target: { conn: string; db: number };
}
const detachedRuns = new Map<string, DetachedRun>();

export const useBatchStore = create<BatchState>((set, get) => {
  const patchProgress = (scope: string, changes: Partial<BatchProgress>) =>
    set((state) => {
      const current = state.progress[scope] ?? idleProgress;
      return {
        progress: { ...state.progress, [scope]: { ...current, ...changes } },
      };
    });

  /**
   * Record or drop the "everything matching" descriptor of one scope. Any edit
   * to the name list turns the selection back into a name list, so it is dropped
   * by every action that edits it.
   */
  const setSweep = (scope: string, sweep: SweepQuery | null) =>
    set((state) => {
      if (!(scope in state.sweeps)) {
        return sweep === null ? state : { sweeps: { ...state.sweeps, [scope]: sweep } };
      }
      const sweeps = { ...state.sweeps };
      delete sweeps[scope];
      if (sweep !== null) {
        sweeps[scope] = sweep;
      }
      return { sweeps };
    });

  /** Drop the descriptors of one scope on the way to another state change. */
  const withoutSweep = (sweeps: Record<string, SweepQuery>, scope: string) => {
    if (!(scope in sweeps)) {
      return sweeps;
    }
    const next = { ...sweeps };
    delete next[scope];
    return next;
  };

  /**
   * Reconcile browsing state once a run can do no more: drop the selection and
   * re-read the whole database area — the flat list, every open tree level in
   * place and the key counts — so badges, TTLs and folder checkboxes match the
   * server. A delete or a move also closes the open key when the run took it.
   */
  const settleRun = (input: {
    connectionId: string;
    db: number;
    kind: BatchKind;
    keys: string[];
    done: number;
    affected: number;
    /** The run reached all of the selection, so membership alone decides. */
    coveredAll: boolean;
    /** A folder ticked whole: what covers the open key is the prefix itself. */
    prefix?: string | null;
    targetDb?: number;
    /** The connection the keys went to, when it is not the source's. */
    targetConn?: string;
  }) => {
    const { connectionId, db, kind, keys, done, affected, coveredAll, targetDb } = input;
    const prefix = input.prefix ?? null;
    const keyspace = useKeyspaceStore.getState();
    const active = keyspace.conns[connectionId]?.selectedKey;
    // Only the open key is asked about, so look for it in the selection
    // directly: a set of a million names cost tens of megabytes to answer this
    // one question. A swept folder has no names, so its prefix answers instead.
    const openKey = active !== null && active !== undefined && active.db === db ? active : null;
    const openIndex = openKey === null ? -1 : keys.indexOf(openKey.key);
    const gone =
      openKey !== null &&
      (prefix !== null
        ? openKey.key.startsWith(prefix)
        : openIndex >= 0 && (coveredAll || openIndex < done));
    if ((kind === 'delete' || kind === 'move') && openKey !== null && gone) {
      useInspectorStore.getState().closeKey(connectionId, db, openKey.key);
    }
    get().clear(connectionId, db);
    refreshAfterBatch(
      connectionId,
      db,
      kind === 'copy' || kind === 'move' ? targetDb : undefined,
      input.targetConn,
    );
    if (affected > 0) {
      refreshHistory();
    }
  };

  /**
   * Hand a delete or an expiry to the backend as one job. Returns as soon as
   * the job is registered: its progress and its final tally arrive as events,
   * so a selection of a million keys never crosses the bridge as names.
   */
  const startJob = async (
    connectionId: string,
    db: number,
    kind: 'delete' | 'ttl' | 'persist',
    keys: string[],
    options: { ttlMs?: number | null; quiet?: boolean },
  ) => {
    const scope = scopeKey(connectionId, db);
    inFlight.add(scope);
    cancelled.delete(scope);
    const sweep = get().sweeps[scope];
    // A folder ticked whole has no names to send, so its prefix is the
    // selection at any size. A filtered "select all" is only worth a walk once
    // the list is large: a sweep reads the whole keyspace, and below this many
    // names the list is the cheaper thing to move.
    const swept =
      sweep !== undefined && (sweep.prefix != null || keys.length >= SWEEP_MIN) ? sweep : null;
    const total = selectionSize(get().selected, get().sweeps, scope);
    const quiet = options.quiet ?? false;
    patchProgress(scope, { ...idleProgress, running: true, kind, total, quiet });
    const action: BulkAction =
      kind === 'delete' ? { kind: 'delete' } : { kind: 'ttl', ttlMs: options.ttlMs ?? null };
    const selection: BulkSelection = swept
      ? {
          mode: 'sweep',
          search: swept.search,
          keyType: swept.type,
          exact: swept.exact,
          glob: swept.glob,
          prefix: swept.prefix ?? null,
          extra: swept.extra ?? [],
          expected: total,
        }
      : { mode: 'keys', keys };
    try {
      const started = await api.bulkStart(connectionId, db, action, selection, quiet);
      patchProgress(scope, { job: started.job, total: started.total });
      // The corner window reads the backend's rows on its own clock; a job that
      // just began should appear there now, not at the next poll.
      void useJobsStore.getState().refreshRecent();
      // A stop asked for while the job was still being registered has nobody to
      // tell yet; it is handed over now rather than ignored.
      if (cancelled.has(scope)) {
        void api.bulkCancel(started.job);
      }
    } catch (error) {
      // A run that never started leaves its reason on the meter, so the panel
      // reports it instead of sitting at zero for ever.
      patchProgress(scope, { running: false, error: toIpcError(error).message });
      inFlight.delete(scope);
    }
  };

  /**
   * Hand a copy to the backend as one job, whether the destination is another
   * database of this connection or a database on another one. The backend
   * decides how the bytes travel — the server duplicates a value inside itself,
   * and carries it across a socket when the destination is another instance —
   * so the window never ships a slice of names.
   *
   * Progress and the final tally come back through the same events a bulk
   * delete uses, which is what lets the panel's meter need no second path.
   *
   * A move never comes this way: it would have to take each key off the source
   * once the destination accepted it, so a run stopped halfway would leave the
   * two sides disagreeing about where those keys live.
   */
  const startCopyJob = async (
    connectionId: string,
    db: number,
    keys: string[],
    targetConn: string,
    options: { targetDb?: number; replace?: boolean; mode?: MigrationMode },
  ) => {
    const scope = scopeKey(connectionId, db);
    inFlight.add(scope);
    cancelled.delete(scope);
    const destination = { conn: targetConn, db: options.targetDb ?? 0 };
    patchProgress(scope, {
      ...idleProgress,
      running: true,
      kind: 'copy',
      total: keys.length,
      target: destination,
    });
    try {
      const started = await api.keysCopyAcross(
        connectionId,
        db,
        destination.conn,
        destination.db,
        keys,
        options.replace ?? true,
        options.mode ?? 'payload',
      );
      patchProgress(scope, { job: started.job, total: started.total });
      // The corner window reads the backend's rows on its own clock; a job that
      // just began should appear there now, not at the next poll.
      void useJobsStore.getState().refreshRecent();
      // A stop asked for while the job was still being registered has nobody to
      // tell yet; it is handed over now rather than ignored.
      if (cancelled.has(scope)) {
        void api.bulkCancel(started.job);
      }
    } catch (error) {
      patchProgress(scope, { running: false, error: toIpcError(error).message });
      inFlight.delete(scope);
    }
  };

  /**
   * Hand a move to the backend as one job. The destination is another database
   * of this same connection: there the server duplicates each value inside
   * itself and the original goes as its copy lands, so a stop leaves what had
   * crossed moved and the rest where it was.
   *
   * It goes to the backend for the reason a delete does — the loop belongs to
   * the server, not the window — and for one more: a move is the only action
   * whose source loses names as it runs, so the tally that counts them should be
   * the one that removed them.
   */
  const startMoveJob = async (
    connectionId: string,
    db: number,
    keys: string[],
    targetDb: number,
    options: { replace?: boolean },
  ) => {
    const scope = scopeKey(connectionId, db);
    inFlight.add(scope);
    cancelled.delete(scope);
    patchProgress(scope, {
      ...idleProgress,
      running: true,
      kind: 'move',
      total: keys.length,
      target: { conn: connectionId, db: targetDb },
    });
    try {
      const started = await api.keysMoveToDb(
        connectionId,
        db,
        targetDb,
        keys,
        options.replace ?? true,
      );
      patchProgress(scope, { job: started.job, total: started.total });
      // The corner window reads the backend's rows on its own clock; a job that
      // just began should appear there now, not at the next poll.
      void useJobsStore.getState().refreshRecent();
      // A stop asked for while the job was still being registered has nobody to
      // tell yet; it is handed over now rather than ignored.
      if (cancelled.has(scope)) {
        void api.bulkCancel(started.job);
      }
    } catch (error) {
      patchProgress(scope, { running: false, error: toIpcError(error).message });
      inFlight.delete(scope);
    }
  };

  return {
    selected: {},
    sweeps: {},
    section: null,
    renameSeed: null,
    setSection: (section, seed = null) => set({ section, renameSeed: seed }),
    progress: {},
    toggle: (connectionId, db, key) =>
      set((state) => {
        const scope = scopeKey(connectionId, db);
        const list = state.selected[scope] ?? [];
        const next = list.includes(key)
          ? list.filter((item) => item !== key)
          : [...list, key];
        return {
          selected: { ...state.selected, [scope]: next },
          sweeps: withoutSweep(state.sweeps, scope),
        };
      }),
    selectMany: (connectionId, db, keys) =>
      set((state) => {
        const scope = scopeKey(connectionId, db);
        return {
          selected: { ...state.selected, [scope]: keys },
          sweeps: withoutSweep(state.sweeps, scope),
        };
      }),
    selectKeys: (connectionId, db, keys, select) =>
      set((state) => {
        const scope = scopeKey(connectionId, db);
        const current = new Set(state.selected[scope] ?? []);
        for (const key of keys) {
          if (select) {
            current.add(key);
          } else {
            current.delete(key);
          }
        }
        return {
          selected: { ...state.selected, [scope]: [...current] },
          sweeps: withoutSweep(state.sweeps, scope),
        };
      }),
    selectSubtree: async (connectionId, db, childPrefix, ownKey, select, subtreeSize = 0) => {
      const scope = scopeKey(connectionId, db);
      // A type-filtered tree is built from loaded rows: tick exactly those keys,
      // never every type the backend index holds under the folder.
      const local = localSubtreeKeys(connectionId, db, childPrefix, ownKey);
      if (local !== null) {
        get().selectKeys(connectionId, db, local, select);
        return;
      }
      // A filtered tree shows a subset of the subtree, so the selection follows
      // the same term instead of ticking keys the reader cannot see.
      const filter = treeFilterOf(useKeyspaceStore.getState().dbs[scope]);
      // A folder too large to list becomes its own prefix: the job matches
      // `<prefix>*` on the server, so a million names never cross the bridge.
      // A narrowed tree keeps the listing path, because a prefix alone would
      // leave the term behind and reach keys the reader cannot see.
      if (select && filter === null && subtreeSize >= SWEEP_MIN) {
        set((state) => ({
          selected: { ...state.selected, [scope]: [] },
          sweeps: {
            ...state.sweeps,
            [scope]: {
              search: '',
              type: null,
              exact: false,
              glob: false,
              prefix: childPrefix,
              extra: ownKey && !ownKey.startsWith(childPrefix) ? [ownKey] : [],
              expected: subtreeSize,
            },
          },
        }));
        return;
      }
      // Unticking the very folder the sweep stands for drops it whole: its
      // name list is empty, so editing the list would leave it standing.
      if (!select && get().sweeps[scope]?.prefix === childPrefix) {
        get().clear(connectionId, db);
        return;
      }
      const result = await api.keyspaceKeysUnder(
        connectionId,
        db,
        childPrefix,
        undefined,
        filter ?? undefined,
      );
      // Include the folder's own key when it also names a real key — and when
      // the term keeps it.
      const keys =
        !filter && ownKey && !result.keys.includes(ownKey) ? [...result.keys, ownKey] : result.keys;
      get().selectKeys(connectionId, db, keys, select);
      if (result.truncated && select) {
        // Only a caller-supplied bound can stop the sweep short; if one did, say
        // so, because the selection is then visibly partial.
        useKeyspaceStore.getState().noteTruncatedSubtree(connectionId, db, keys.length);
      }
    },
    selectAllMatching: async (connectionId, db, query) => {
      const scope = scopeKey(connectionId, db);
      const read = await readMatchedKeys(connectionId, db, query);
      const keys = read.keys;
      if (read.truncated) {
        // A sweep only stands for the whole match set, so a walk that stopped
        // short of it cannot become one.
        useKeyspaceStore.getState().noteTruncatedSubtree(connectionId, db, keys.length);
      }
      const current = new Set(get().selected[scope] ?? []);
      const allSelected = keys.length > 0 && keys.every((key) => current.has(key));
      get().selectKeys(connectionId, db, keys, !allSelected);
      // "Everything matching" stays a filter rather than a name list, so a write
      // over it can sweep the server instead of shipping every name. Deselecting,
      // or a selection covering only part of the match set, leaves a name list.
      setSweep(
        scope,
        allSelected || read.truncated
          ? null
          : { search: query.search.trim(), type: query.type, exact: query.exact, glob: query.glob },
      );
    },
    clear: (connectionId, db) =>
      set((state) => {
        const scope = scopeKey(connectionId, db);
        return {
          selected: { ...state.selected, [scope]: [] },
          sweeps: withoutSweep(state.sweeps, scope),
          // The panel is closing; the next one starts on its first group.
          section: null,
          renameSeed: null,
        };
      }),
    fillNames: async (connectionId, db) => {
      const scope = scopeKey(connectionId, db);
      const sweep = get().sweeps[scope];
      // Only a prefix selection has names to read; a filtered "select all"
      // already shipped them, and a list that is there needs no second trip.
      if (!sweep?.prefix || (get().selected[scope]?.length ?? 0) > 0) {
        return;
      }
      const result = await api.keyspaceKeysUnder(
        connectionId,
        db,
        sweep.prefix,
        undefined,
        undefined,
      );
      // The folder's own key is one the prefix cannot match, so it rides along
      // exactly as it does when the folder is ticked by listing it.
      const keys = new Set(result.keys);
      for (const name of sweep.extra ?? []) {
        keys.add(name);
      }
      set((state) => ({ selected: { ...state.selected, [scope]: [...keys] } }));
    },
    dismiss: (connectionId, db) =>
      set((state) => {
        const scope = scopeKey(connectionId, db);
        if (!state.progress[scope]) {
          return state;
        }
        const progress = { ...state.progress };
        delete progress[scope];
        return { progress };
      }),
    run: async (connectionId, db, kind, options = {}) => {
      const scope = scopeKey(connectionId, db);
      const keys = get().selected[scope] ?? EMPTY_KEYS;
      const size = selectionSize(get().selected, get().sweeps, scope);
      if (size === 0 || inFlight.has(scope)) {
        return;
      }
      // An expiry becomes one backend job, which streams its own slices and
      // reports the tally as events. A delete is no longer sent this way: the
      // batch panel runs it in this window (`deleteSelection`), so it is listed
      // in the task centre and a stop there reaches the loop doing the work.
      // The backend action stays available for callers outside the panel.
      // A copy is a job too, in every direction: the two ends are what decide
      // whether the server duplicates the value or this process carries it. A
      // move inside one connection is the third: the server copies in place and
      // the source names go as they land, so the run that removed them is the
      // one that counts them.
      if (kind !== 'copy' && kind !== 'move') {
        await startJob(connectionId, db, kind, keys, options);
        return;
      }
      // A copy or a move carries names, and a folder ticked whole has none.
      if (keys.length === 0) {
        return;
      }
      const targetConn = options.targetConn ?? connectionId;
      if (kind === 'copy') {
        await startCopyJob(connectionId, db, keys, targetConn, options);
        return;
      }
      if (targetConn !== connectionId) {
        // Only a copy crosses instances: a move would have to take each key off
        // the source once the destination accepted it. A move asked for anyway
        // is refused rather than run against the wrong server.
        return;
      }
      await startMoveJob(connectionId, db, keys, options.targetDb ?? 0, options);
    },
    migrateKey: async (connectionId, db, key, kind, options) => {
      const targetConn = options.targetConn ?? connectionId;
      if (kind === 'move' && targetConn !== connectionId) {
        // Only a copy crosses instances: a move would have to take the key off
        // the source once the destination accepted it.
        return;
      }
      const started =
        kind === 'copy'
          ? await api.keysCopyAcross(
              connectionId,
              db,
              targetConn,
              options.targetDb,
              [key],
              options.replace,
            )
          : await api.keysMoveToDb(connectionId, db, options.targetDb, [key], options.replace);
      detachedRuns.set(started.job, {
        connectionId,
        db,
        key,
        kind,
        target: { conn: targetConn, db: options.targetDb },
      });
      // The corner window reads the backend's rows on its own clock; a job that
      // just began should appear there now, not at the next poll.
      void useJobsStore.getState().refreshRecent();
    },
    deleteSelection: async (connectionId, db, task, quiet = false) => {
      const scope = scopeKey(connectionId, db);
      // The selection belongs to this run, so it is read out here and let go
      // before the first slice: the rows stop reading as "about to be deleted"
      // the moment the delete starts, and a folder sweep keeps its prefix just
      // long enough to be turned into names below.
      const names = get().selected[scope] ?? EMPTY_KEYS;
      const sweep = get().sweeps[scope] ?? null;
      get().clear(connectionId, db);
      const keys = names.length > 0 ? names : sweep === null ? EMPTY_KEYS : await namesOfSweep(connectionId, db, sweep);
      if (keys.length === 0) {
        return [];
      }
      const active = useKeyspaceStore.getState().conns[connectionId]?.selectedKey ?? null;
      // The same chunked delete the tree runs for a folder: one strip reports
      // it, a stop lands between two slices, and the keyspace is re-read whole.
      const removed = await useKeyspaceStore
        .getState()
        .deleteRows(connectionId, db, keys, task, quiet);
      if (removed === null) {
        return null;
      }
      // A key the run took cannot stay open behind it.
      if (active !== null && active.db === db && removed.includes(active.key)) {
        useInspectorStore.getState().closeKey(connectionId, db, active.key);
      }
      return removed;
    },
    renameSelected: async (connectionId, db, keys, rule, options = {}) => {
      const pairs = buildRenamePairs(keys, rule);
      const outcome: RenameOutcome = { renamed: 0, conflicts: [], done: 0 };
      if (pairs.length === 0) {
        return outcome;
      }
      for (const chunk of chunkBySize(pairs, pairBytes)) {
        if (options.stopped?.()) {
          break;
        }
        const result = await api.keyRenameMany(connectionId, db, chunk);
        outcome.renamed += result.renamed;
        outcome.conflicts.push(...result.conflicts);
        outcome.done += chunk.length;
        await yieldToUi();
        options.onProgress?.(outcome.done, outcome.renamed);
      }
      // Reconcile browsing state. A renamed active key no longer exists under
      // its old name, so drop the inspector rather than show a stale value.
      const keyspace = useKeyspaceStore.getState();
      const active = keyspace.conns[connectionId]?.selectedKey;
      const touched = new Set(keys);
      if (active && active.db === db && touched.has(active.key)) {
        useInspectorStore.getState().closeKey(connectionId, db, active.key);
      }
      refreshAfterBatch(connectionId, db);
      if (outcome.renamed > 0) {
        refreshHistory();
      }
      return outcome;
    },
    cancel: (connectionId, db) => {
      const scope = scopeKey(connectionId, db);
      cancelled.add(scope);
      const job = get().progress[scope]?.job ?? null;
      patchProgress(scope, { running: false, cancelled: true });
      if (job !== null) {
        // The loop stops at its next slice boundary; the settled event carries
        // whatever it had done by then.
        void api.bulkCancel(job);
      }
    },
    applyProgress: (event) =>
      set((state) => {
        const scope = scopeKey(event.id, event.db);
        const current = state.progress[scope];
        // A run that was stopped, dismissed or never started here is not
        // revived by an event: only a live meter takes a live tally.
        if (!current || !current.running) {
          return state;
        }
        if (current.job !== null && current.job !== event.job) {
          return state;
        }
        return {
          progress: {
            ...state.progress,
            [scope]: {
              ...current,
              job: event.job,
              done: event.done,
              total: event.total,
              affected: event.affected,
            },
          },
        };
      }),
    applySettled: (event) => {
      const sent = detachedRuns.get(event.job);
      if (sent) {
        // A key of the inspector's own that left the source: the panel showing
        // it has nothing left to read.
        detachedRuns.delete(event.job);
        if (sent.kind === 'move' && event.affected > 0) {
          useInspectorStore.getState().closeKey(sent.connectionId, sent.db, sent.key);
        }
        refreshAfterBatch(sent.connectionId, sent.db, sent.target.db, sent.target.conn);
        if (event.affected > 0) {
          refreshHistory();
        }
        return;
      }
      const scope = scopeKey(event.id, event.db);
      const current = get().progress[scope];
      if (!current || (current.job !== null && current.job !== event.job)) {
        return;
      }
      const keys = get().selected[scope] ?? EMPTY_KEYS;
      const sweep = get().sweeps[scope];
      // A sweep that ran to its end acted on everything its filter matched, so
      // membership in the selection is all it takes for the open key to be gone.
      // One that was stopped has no such promise.
      const swept = sweep !== undefined && !event.cancelled;
      patchProgress(scope, {
        running: false,
        job: event.job,
        done: event.done,
        total: event.total,
        affected: event.affected,
        cancelled: event.cancelled,
        failed: event.failed,
        failures: event.failures,
        error: event.error,
      });
      inFlight.delete(scope);
      cancelled.delete(scope);
      settleRun({
        connectionId: event.id,
        db: event.db,
        kind: current.kind ?? 'delete',
        keys,
        done: event.done,
        affected: event.affected,
        coveredAll: swept,
        prefix: swept ? (sweep.prefix ?? null) : null,
        // A copy that crossed connections re-reads the database it landed in,
        // which the source's own scope would never name.
        targetConn: current.target?.conn,
        targetDb: current.target?.db,
      });
    },
    forget: (connectionId) =>
      set((state) => {
        const prefix = `${connectionId}:`;
        const selected: Record<string, string[]> = {};
        for (const [key, value] of Object.entries(state.selected)) {
          if (!key.startsWith(prefix)) {
            selected[key] = value;
          }
        }
        const sweeps: Record<string, SweepQuery> = {};
        for (const [key, value] of Object.entries(state.sweeps)) {
          if (!key.startsWith(prefix)) {
            sweeps[key] = value;
          }
        }
        const progress: Record<string, BatchProgress> = {};
        for (const [key, value] of Object.entries(state.progress)) {
          if (!key.startsWith(prefix)) {
            progress[key] = value;
          }
        }
        for (const scope of [...inFlight]) {
          if (scope.startsWith(prefix)) {
            inFlight.delete(scope);
          }
        }
        return { selected, sweeps, progress };
      }),
  };
});

/**
 * Re-read the database area once a batch has settled. Refreshing only the flat
 * row list used to leave the browse tree showing keys that had been deleted or
 * moved away, and because a folder's checkbox is judged against that cached
 * `keyCount`, a stale tree made "select all" impossible to satisfy afterwards.
 *
 * A copy or a move also lands in another database: when that one is already
 * being browsed it is re-read too, otherwise its folders keep counting keys
 * that only just arrived. A copy into another connection re-reads that
 * connection's database on the same reasoning.
 */
function refreshAfterBatch(
  connectionId: string,
  db: number,
  targetDb?: number,
  targetConn?: string,
): void {
  const keyspace = useKeyspaceStore.getState();
  void keyspace.refreshAfterWrite(connectionId, db);
  const conn = targetConn ?? connectionId;
  if (targetDb !== undefined && (conn !== connectionId || targetDb !== db)) {
    // Only a database the browser holds is worth re-reading here; one it has
    // never opened is read fresh the first time it is looked at.
    if (keyspace.dbs[`${conn}:${targetDb}`]) {
      void keyspace.refreshAfterWrite(conn, targetDb);
    }
  }
}
