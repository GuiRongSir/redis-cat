import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { Dropdown, Progress } from 'antd';
import {
  Ban,
  CheckSquare,
  ChevronsUpDown,
  ListChecks,
  Loader2,
  Plus,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { defaultDb } from '../lib/cluster';
import { errorText } from '../lib/errors';
import { api } from '../lib/ipc';
import { dbLabel, visibleDatabases } from '../lib/keyspace';
import type {
  ConnectionProfile,
  ConnectionRuntime,
  KeyType,
  KeyspaceProgressEvent,
  TreeNodeView,
} from '../lib/types';
import { idleProgress } from '../lib/types';
import { selectionSize, useBatchStore, EMPTY_KEYS, type BatchSection } from '../store/batch';
import { useArchiveStore } from '../store/archive';
import { useTaskStore } from '../store/tasks';
import { useInspectorStore } from '../store/inspector';
import { useKeyspaceStore, type DbEntry } from '../store/keyspace';
import { useSavedKeysStore } from '../store/savedKeys';
import { useInspectorSingle, useUiStore } from '../store/ui';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { useValueStore } from '../store/value';
import { ArchiveJobs } from './ArchiveJobs';
import { BatchBar } from './BatchBar';
import { DbFilterRow } from './DbFilterRow';
import { ExpandedShelf } from './ExpandedShelf';
import { DbKeyModes, type DbKeyMode } from './DbKeyModes';
import { DbMoreMenu } from './DbMoreMenu';
import { FlushDbDialog } from './FlushDbDialog';
import { ImportKeysDialog } from './ImportKeysDialog';
import { KeyOpsDialogs, type KeyOp, type KeyOpRequest } from './KeyOpsDialogs';
import { KeyTree } from './KeyTree';
import { NewKeyDialog } from './NewKeyDialog';
import { SavedShelfMoreMenu } from './SavedShelfMoreMenu';
import { ScanToggle } from './ScanToggle';
import { SearchTree } from './SearchTree';
import { TaskDock } from './TaskDock';
import { UnsavedCloseDialog } from './UnsavedCloseDialog';
import { ValuePanel } from './ValuePanel';
import {
  Caret,
  CursorMenu,
  DbGlyph,
  LiveUpdateIcon,
  markerStyle,
  type CursorMenuItem,
} from './ui';

interface KeyspacePanelProps {
  profile: ConnectionProfile;
  runtime: ConnectionRuntime;
}

function isSettled(status: string | undefined): boolean {
  return status === 'paused' || status === 'ready' || status === 'cancelled';
}

/**
 * Whether one database's filter row is currently narrowing the list. Every
 * database is judged on its own terms: a filter left on one of them must not
 * keep another from seeding its keys.
 */
function isFiltered(entry: DbEntry | undefined): boolean {
  return Boolean(entry && (entry.search.trim().length > 0 || entry.filterType !== null));
}

/** How often live update samples `INFO keyspace` for each watched database. */
const LIVE_POLL_MS = 5_000;

/**
 * Dense three-pane keyspace browser. The middle column lists every Redis
 * database as a collapsible node; expanding one lazily scans it and renders its
 * keys beneath, in the view the connection is configured for. Several databases
 * stay open at once and each keeps its own filter row, list window and scan
 * state, so switching between them never rewrites what another one shows. Only
 * the *active* database owns the inline row tools (rescan, new key, live
 * update, flush) and the batch bar. The right column is the value inspector for
 * whichever key is selected (across any open db).
 */
export function KeyspacePanel({ profile, runtime }: KeyspacePanelProps) {
  const { t } = useTranslation();
  const conn = useKeyspaceStore((state) => state.conns[profile.id]);
  const setActiveDb = useKeyspaceStore((state) => state.setActiveDb);
  const setFlatView = useKeyspaceStore((state) => state.setFlatView);
  const toggleDb = useKeyspaceStore((state) => state.toggleDb);
  const cancelScan = useKeyspaceStore((state) => state.cancelScan);
  const resumeScan = useKeyspaceStore((state) => state.resumeScan);
  const resumeScanQuietly = useKeyspaceStore((state) => state.resumeScanQuietly);
  const pauseScan = useKeyspaceStore((state) => state.pauseScan);
  const resumeRows = useKeyspaceStore((state) => state.resumeRows);
  const startScan = useKeyspaceStore((state) => state.startScan);
  const applyView = useKeyspaceStore((state) => state.applyView);
  const selectKey = useKeyspaceStore((state) => state.selectKey);
  const refreshAfterWrite = useKeyspaceStore((state) => state.refreshAfterWrite);
  const loadDbSizes = useKeyspaceStore((state) => state.loadDbSizes);
  const forgetValue = useValueStore((state) => state.forget);
  const forgetTabs = useInspectorStore((state) => state.forget);
  const forgetBatch = useBatchStore((state) => state.forget);
  const forgetArchive = useArchiveStore((state) => state.forget);
  const forgetTasks = useTaskStore((state) => state.forget);
  const pushToast = useToastStore((state) => state.push);
  const single = useInspectorSingle();
  // The mark every database leads with: a picture, a tint and a size the reader
  // may set in preferences, or the drawn mark they fall back to.
  const dbIconImage = useUiStore((state) => state.dbIconImage);
  const dbIconColor = useUiStore((state) => state.dbIconColor);
  const dbIconSize = useUiStore((state) => state.dbIconSize);
  // The tab strip owns the panel once keys are open: closing the last tab drops
  // the selection, so `selected` alone cannot decide whether to show it. A cap
  // of one has no strip, and the selected key is all there is.
  const openTabs = useInspectorStore((state) => state.byConn[profile.id]?.tabs.length ?? 0);

  const activeDb = conn?.activeDb ?? defaultDb(profile.mode, profile.db);
  const expandedDbs = conn?.expandedDbs ?? [];
  const selected = conn?.selectedKey ?? null;
  const error = conn?.error ?? null;
  // Server-reported key counts, shown on every database row even when closed.
  const dbSizes = useKeyspaceStore((state) => state.dbSizes[profile.id]);

  // The active database owns the search box, batch bar and scan progress.
  const activeEntry = useKeyspaceStore((state) =>
    state.conns[profile.id]
      ? state.dbs[`${profile.id}:${state.conns[profile.id]!.activeDb}`]
      : undefined,
  );
  const selectedKeys = useBatchStore((state) => state.selected[`${profile.id}:${activeDb}`] ?? EMPTY_KEYS);
  /** How many keys the selection covers, whether listed by name or by prefix. */
  const batchCount = useBatchStore((state) =>
    selectionSize(state.selected, state.sweeps, `${profile.id}:${activeDb}`),
  );
  const batchProgress = useBatchStore((state) => state.progress[`${profile.id}:${activeDb}`]);
  const selectAllMatching = useBatchStore((state) => state.selectAllMatching);
  const clearBatch = useBatchStore((state) => state.clear);
  const dismissBatch = useBatchStore((state) => state.dismiss);

  const progress = activeEntry?.progress ?? idleProgress();
  const delimiter = profile.keyDelimiter || ':';
  const databases = Math.max(runtime.databases, 1);
  const scanning = progress.status === 'scanning';
  const [newKeyOpen, setNewKeyOpen] = useState(false);
  // The single-key dialog a row menu asked for: one key at a time, and no batch
  // selection is read or written for it.
  const [keyOp, setKeyOp] = useState<KeyOpRequest | null>(null);
  // Prefix the create form opens with: a tree row hands over its own, the
  // database's own button hands over nothing.
  const [newKeyName, setNewKeyName] = useState('');
  // The key a detach is waiting on, while its tab still holds a draft.
  const [detachAsk, setDetachAsk] = useState<{ db: number; key: string } | null>(null);
  // Which shelf each expanded database shows beneath its keys. Local to the
  // panel: it is a view choice, not part of the connection profile.
  const [keyModes, setKeyModes] = useState<Record<number, DbKeyMode>>({});

  /**
   * Opens a key's window first and lets the tab go after: a window that failed
   * to open leaves the tab exactly where it was.
   */
  const runDetach = useCallback(
    (db: number, key: string) => {
      void api
        .openKeyWindow(profile.id, db, key)
        .then(() => {
          const tab = useInspectorStore
            .getState()
            .byConn[profile.id]?.tabs.find((entry) => entry.db === db && entry.key === key);
          if (tab) {
            useInspectorStore.getState().close(profile.id, tab.id);
          } else {
            // Single-tab mode keeps no strip: clearing the selection is what
            // closes the key here, and keeps this window from showing it twice.
            selectKey(profile.id, db, null);
          }
        })
        .catch((cause) => pushToast('error', errorText(t, cause)));
    },
    [profile.id, pushToast, selectKey, t],
  );

  /**
   * Move one key out of the strip and into a window of its own. The window
   * shows that key alone, so the tab it leaves closes behind it — and a draft
   * in that tab would go with it, which is why a dirty tab asks first.
   */
  const detachKey = useCallback(
    (db: number, key: string) => {
      const state = useInspectorStore.getState();
      const tab = state.byConn[profile.id]?.tabs.find(
        (entry) => entry.db === db && entry.key === key,
      );
      if (tab && state.unsaved[tab.id]) {
        setDetachAsk({ db, key });
        return;
      }
      runDetach(db, key);
    },
    [profile.id, runDetach],
  );

  function openCreateKey(prefix: string) {
    setNewKeyName(prefix);
    setNewKeyOpen(true);
  }
  // The bulk "import data" dialog the create form hands off to; a sibling modal
  // that stages a whole archive against the database it opens on.
  const [importOpen, setImportOpen] = useState(false);
  // Bulk-select mode: key checkboxes stay hidden until the filter-row toggle is on.
  const [bulkMode, setBulkMode] = useState(false);
  const [flushOpen, setFlushOpen] = useState(false);
  const [liveDbs, setLiveDbs] = useState<Set<number>>(() => new Set());
  // The database row a right-click opened on, parked where the cursor was.
  const [dbMenu, setDbMenu] = useState<{ db: number; x: number; y: number } | null>(null);
  // Filtering lives on each database's own entry (`search` / `filterType` /
  // `exact`): every open database shows its row, and switching never inherits
  // another one's terms. The bulk "select all" below reads the terms off the
  // entry it is asked about, so a right-click on another database carries its
  // own filter with it.
  const committedSearch = activeEntry?.search ?? '';
  // Whether that list is a filtered result set rather than the whole keyspace:
  // the bulk "select all" counts against the match total either way.
  const searching = isFiltered(activeEntry);
  // A per-connection preference: every expanded database opens on a flat list of
  // its keys instead of the prefix tree, active or not.
  const flatBrowse = (profile.defaultKeyView ?? 'tree') === 'flat';
  // A committed term is answered by whichever view this connection shows: the
  // store needs to know that to fetch rows or filtered tree levels for it.
  useEffect(() => {
    setFlatView(profile.id, flatBrowse);
  }, [profile.id, flatBrowse, setFlatView]);

  // The pinned and recent shelves are per connection, read once when the panel
  // opens and refreshed by the store whenever either shelf changes.
  useEffect(() => {
    void useSavedKeysStore.getState().load(profile.id);
  }, [profile.id]);
  // One database at a time, behind a picker in a bar of its own. The choice is
  // the connection's, made where the rest of its browsing preferences are.
  const picker = (profile.dbNavMode ?? 'list') === 'picker';
  const visible = visibleDatabases(profile, databases);
  // The picker honours the connection's filter, but never hides the database the
  // panel is actually on: that one can be the profile's default outside an
  // `include` list, and a picker with no current entry would read as no database.
  const pickable = visible.includes(activeDb)
    ? visible
    : [...visible, activeDb].sort((left, right) => left - right);

  // Bulk-select mode is scoped to the database you're acting on; switching
  // databases drops back to the collapsed (no-checkbox) view. An action that
  // switches in order to tick something says so first, so the boxes it is about
  // to use are the ones that land.
  const enterBulk = useRef(false);
  useEffect(() => {
    setBulkMode(enterBulk.current);
    enterBulk.current = false;
  }, [activeDb]);

  // The picker shows one database and nothing else, so that one has to be the
  // open one: with no row left to expand it from, nothing would ever scan it.
  useEffect(() => {
    if (picker && conn && !expandedDbs.includes(activeDb)) {
      setActiveDb(profile.id, activeDb);
    }
  }, [picker, conn, expandedDbs, activeDb, profile.id, setActiveDb]);

  function toggleLive(db: number) {
    setLiveDbs((previous) => {
      const next = new Set(previous);
      if (next.has(db)) {
        next.delete(db);
      } else {
        next.add(db);
      }
      return next;
    });
  }

  // Draggable divider: the keyspace column can be resized from its right edge.
  const splitRef = useRef<HTMLDivElement>(null);
  const [treeWidth, setTreeWidth] = useState<number | null>(null);
  const draggingRef = useRef(false);

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !splitRef.current) {
      return;
    }
    const rect = splitRef.current.getBoundingClientRect();
    // The inline db toolbar needs room; keep the browse column wide enough.
    const min = 236;
    const max = Math.max(rect.width - 360, min);
    setTreeWidth(Math.min(Math.max(event.clientX - rect.left, min), max));
  };
  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  // A stable signature of every open database's scan/progress/tree state, so
  // the lazy-scan effect re-runs only when something actually changes.
  const browseSignature = useKeyspaceStore((state) => {
    const c = state.conns[profile.id];
    if (!c) {
      return '';
    }
    return c.expandedDbs
      .map((db) => {
        const e = state.dbs[`${profile.id}:${db}`];
        // Each database's own filters are part of its signature, so committing or
        // clearing one only re-runs the seeding below for that database. Length
        // rather than text, so a query containing the separator cannot collide.
        const filter = `${e?.search.length ?? -1}/${e?.filterType ?? 'any'}/${
          e?.glob ? 'glob' : 'text'
        }`;
        return `${db}:${e?.scanRequestedFor ?? 'x'}:${e?.progress.status ?? 'idle'}:${
          e && e.treeByPrefix[''] ? 'y' : 'n'
        }:${filter}`;
      })
      .join('|');
  });

  // Lazy scan + tree seeding: any expanded database without a scan for its
  // current db gets one; once it settles its root tree level is loaded. Opening
  // one also applies the profile's default filter, so the first thing it lists
  // is what the connection is meant to show.
  useEffect(() => {
    const state = useKeyspaceStore.getState();
    const c = state.conns[profile.id];
    if (!c) {
      return;
    }
    for (const db of c.expandedDbs) {
      const e = state.dbs[`${profile.id}:${db}`];
      if (e?.scanRequestedFor === db) {
        if (!isFiltered(e) && isSettled(e.progress.status) && !e.treeByPrefix['']) {
          void state.loadTree(profile.id, db, '', delimiter);
        }
        continue;
      }
      // The filter is in place before the first scan, so the panel never paints
      // every key and then collapses to the pattern. A database that already
      // carries a filter of its own is left exactly as the user left it.
      const seeded = state.seedDefaultFilter(profile.id, db, profile.defaultKeyPattern);
      void state.startScan(profile.id, db, false, profile.scanBatchSize);
      if (seeded) {
        // `SCAN MATCH` needs no index, so the narrowed window can be asked for
        // right away rather than after the scan settles.
        void state.applyView(profile.id, db);
      }
    }
  }, [browseSignature, profile.id, delimiter]);

  // Fetch every database's key count as soon as the connection is live, and
  // again whenever an expanded database's scan settles so badges stay current.
  useEffect(() => {
    void loadDbSizes(profile.id);
  }, [profile.id, browseSignature, loadDbSizes]);

  // Drop the inspector together with this connection's browsing state.
  useEffect(
    () => () => {
      forgetTabs(profile.id);
      forgetValue(profile.id);
      forgetBatch(profile.id);
      forgetArchive(profile.id);
      forgetTasks(profile.id);
    },
    [profile.id, forgetTabs, forgetValue, forgetBatch, forgetArchive, forgetTasks],
  );

  // Backend progress events, routed to the event's own database.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<KeyspaceProgressEvent>('keyspace://progress', (event) => {
      if (!disposed && event.payload.id === profile.id) {
        void useKeyspaceStore
          .getState()
          .applyProgress(profile.id, event.payload.db, event.payload.progress, delimiter);
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Plain browser preview has no Tauri event bus; progress stays idle.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [profile.id, delimiter]);

  // Live update: sample each watched database's key count and refresh only the
  // ones that changed. A keep-layout refresh rewrites the open tree in place
  // instead of collapsing it.
  useEffect(() => {
    if (liveDbs.size === 0) {
      return;
    }
    let disposed = false;
    let busy = false;
    const timer = window.setInterval(() => {
      if (busy) {
        return;
      }
      busy = true;
      void (async () => {
        const before = useKeyspaceStore.getState().dbSizes[profile.id] ?? {};
        await loadDbSizes(profile.id);
        if (disposed) {
          return;
        }
        const after = useKeyspaceStore.getState().dbSizes[profile.id] ?? {};
        for (const db of liveDbs) {
          if ((before[db] ?? 0) === (after[db] ?? 0)) {
            continue;
          }
          const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
          if (entry?.progress.status === 'scanning') {
            continue;
          }
          await startScan(profile.id, db, true, profile.scanBatchSize);
        }
      })().finally(() => {
        busy = false;
      });
    }, LIVE_POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [liveDbs, profile.id, loadDbSizes, startScan]);

  // Which page-one fetch each database's flat list already owns, keyed by
  // `<db>:<scan target>:<status>`. An explicit filter action drops its own
  // database's entries so the seeding below hands the next fetch back to it.
  const flatFetchedFor = useRef<Set<string>>(new Set());

  function forgetFlatFetch(db: number) {
    const prefix = `${db}:`;
    for (const signature of flatFetchedFor.current) {
      if (signature.startsWith(prefix)) {
        flatFetchedFor.current.delete(signature);
      }
    }
  }

  // Every expanded database's list state, subscribed for two reasons: each one
  // renders its own page window, so a background database has to repaint when its
  // keys land, and a page still in flight or a scan that has not settled must
  // re-run the seeding below once either changes.
  const dbViewSignature = useKeyspaceStore((state) => {
    const c = state.conns[profile.id];
    if (!c) {
      return '';
    }
    return c.expandedDbs
      .map((db) => {
        const e = state.dbs[`${profile.id}:${db}`];
        return `${db}:${e?.scanRequestedFor ?? 'x'}:${e?.progress.status ?? 'idle'}:${
          e?.loadingRows ? 'l' : 'r'
        }:${e?.rows.length ?? -1}:${e?.total ?? -1}:${e?.searchExhausted ? 'e' : 'm'}:${
          // Term length rather than its text: a query may contain the separator,
          // and a collision here would silently skip a repaint.
          e?.search.length ?? -1
        }:${e?.filterType ?? 'any'}:${e?.exact ? 'exact' : 'part'}:${
          e?.glob ? 'glob' : 'text'
        }:${e?.suspended ? 's' : ''}:${e?.guard ?? ''}`;
      })
      .join('|');
  });

  // Flat browse needs the page window the tree never asks for, and it only has
  // something to show once the scan settles: fetched mid-scan, page one reads an
  // empty index, which painted an empty list plus a (0) badge and left the keys
  // to appear only after a manual rescan. `applyProgress` also refreshes on the
  // settle transition, and the store replays whichever request lands while a
  // page is still in flight, so neither path can be dropped. Every expanded
  // database is seeded, not just the active one — the connection's view choice
  // applies to all of them, so switching databases never flips another one's
  // render mode.
  useEffect(() => {
    if (!flatBrowse) {
      return;
    }
    const state = useKeyspaceStore.getState();
    const c = state.conns[profile.id];
    if (!c) {
      return;
    }
    for (const db of c.expandedDbs) {
      const entry = state.dbs[`${profile.id}:${db}`];
      // A filtered database's window belongs to its filter action and to the
      // search cursor, not to this seeding.
      if (!entry || entry.loadingRows || isFiltered(entry) || !isSettled(entry.progress.status)) {
        continue;
      }
      const signature = `${db}:${entry.scanRequestedFor}:${entry.progress.status}`;
      if (flatFetchedFor.current.has(signature)) {
        continue;
      }
      flatFetchedFor.current.add(signature);
      void applyView(profile.id, db);
    }
  }, [flatBrowse, dbViewSignature, profile.id, applyView]);

  // The active sub-tab's ↻ bumps this counter: rescan the open database in
  // place (keep-layout) so the tree refreshes without collapsing. The first
  // render is skipped because mount already scans.
  const refreshNonce = useViewRefresh(profile.id, 'keys');
  const skipFirstRefresh = useRef(true);
  useEffect(() => {
    if (skipFirstRefresh.current) {
      skipFirstRefresh.current = false;
      return;
    }
    const state = useKeyspaceStore.getState();
    const active = state.conns[profile.id]?.activeDb;
    if (active === undefined) {
      return;
    }
    const entry = state.dbs[`${profile.id}:${active}`];
    if (!entry || isSettled(entry.progress.status)) {
      void state.startScan(profile.id, active, true, profile.scanBatchSize);
    }
  }, [refreshNonce, profile.id]);

  // Clicking a database row selects it; only its chevron folds the branch, so
  // a click on the name or the empty tail never collapses the open tree.
  function onDbRowClick(db: number) {
    setActiveDb(profile.id, db);
  }

  function onDbChevronClick(db: number, isExpanded: boolean) {
    if (isExpanded) {
      toggleDb(profile.id, db);
    } else {
      setActiveDb(profile.id, db);
    }
  }

  // "Current list" is the whole view, not just the loaded page. While a search
  // or type filter is active the flat-list total is authoritative; while plain
  // tree-browsing, that list may never have been fetched (the tree loads its own
  // levels), so fall back to the scan's key count — the very number the row
  // badge shows. Trusting the flat total alone left it at 0 and stopped the bulk
  // toggle from ever reaching its all-selected state.
  const viewTotal = searching
    ? activeEntry?.total ?? null
    : activeEntry?.progress.total ?? dbSizes?.[activeDb] ?? null;
  const allRowsSelected =
    viewTotal != null && viewTotal > 0 && selectedKeys.length >= viewTotal;
  // The overflow menu offers the batch flow in two plain steps instead of one
  // cycling button: a latch that reveals the per-key checkboxes and clears any
  // stale selection as it changes, then — while it is on — selecting or clearing
  // the entire current view.
  function toggleBulk() {
    setActiveDb(profile.id, activeDb);
    clearBatch(profile.id, activeDb);
    dismissBatch(profile.id, activeDb);
    setBulkMode(!bulkMode);
  }

  // Turns the checkboxes on for one database, switching to it first when the
  // action was aimed at a row that is not the open one.
  function enterBatchOn(db: number) {
    if (db !== activeDb) {
      enterBulk.current = true;
      setActiveDb(profile.id, db);
      return;
    }
    if (!bulkMode) {
      setBulkMode(true);
    }
  }

  // Selects everything one database's view matches, using that database's own
  // terms rather than the open one's.
  function selectAllOn(db: number) {
    const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
    enterBatchOn(db);
    void selectAllMatching(profile.id, db, {
      search: entry?.search ?? '',
      type: entry?.filterType ?? null,
      exact: entry?.exact === true,
      glob: entry?.glob === true,
    });
  }

  function selectAllView() {
    selectAllOn(activeDb);
  }

  // Ticks one row (a folder's whole subtree) without opening a group: a leaf's
  // own key, or every key below a folder — a folder too large to list becomes
  // its own prefix and never crosses the bridge.
  function selectRowOn(db: number, node: TreeNodeView) {
    const batch = useBatchStore.getState();
    enterBatchOn(db);
    if (node.isKey && node.keyCount === 1) {
      batch.selectKeys(profile.id, db, [node.prefix], true);
    } else {
      void batch.selectSubtree(
        profile.id,
        db,
        `${node.prefix}${delimiter}`,
        node.isKey ? node.prefix : null,
        true,
        node.keyCount,
      );
    }
  }

  // A row's action entry ticks it and then names the group to show, so the
  // panel lands on the action the click asked for instead of its first one.
  function actOnRow(db: number, node: TreeNodeView, section: BatchSection) {
    selectRowOn(db, node);
    // A rename that starts from a row starts from its name: the key itself, or
    // the folder path its keys share.
    useBatchStore.getState().setSection(section, section === 'rename' ? node.prefix : null);
  }

  // The same one-click entry for a hit list: every key the row stands for in
  // the filtered view, and the group the click asked for.
  function actOnKeys(db: number, keys: string[], section: BatchSection, seed?: string) {
    enterBatchOn(db);
    const batch = useBatchStore.getState();
    batch.selectKeys(profile.id, db, keys, true);
    batch.setSection(section, section === 'rename' ? (seed ?? null) : null);
  }

  // A single key's own dialog: export, expiry, migrate or rename, raised over
  // this row alone. Nothing here touches the batch selection.
  function openKeyOp(db: number, op: KeyOp, key: string, keyType?: KeyType | null) {
    setKeyOp({ op, db, key, keyType });
  }

  function clearOn(db: number) {
    clearBatch(profile.id, db);
    dismissBatch(profile.id, db);
  }

  function clearSelection() {
    clearOn(activeDb);
  }

  const percent =
    progress.total && progress.total > 0
      ? Math.min(100, Math.round((progress.scanned / progress.total) * 100))
      : null;
  // The line speaks of a scan still running. A finished one leaves `scanned` at
  // `total`, which would otherwise keep the bar painted full across the panel as
  // though keys were still being read; a scan that measured nothing — an empty
  // database, or none asked for — would leave it standing at the indeterminate
  // width with nothing behind it. Both take the whole control out of the layout.
  // A scan stopped short is unfinished business, and its line stays where it
  // stopped.
  const lineVisible = scanning || (percent !== null && percent < 100);
  // Authoritative count shown in the flush confirmation. Emptying a database
  // clears every key, so this figure always speaks of the whole keyspace.
  const activeCount = activeEntry?.progress.total ?? dbSizes?.[activeDb] ?? null;
  // The figure beside a database's name is its current view: while a term
  // narrows it, that is the term's count — never the keyspace behind it.
  const activeViewCount = isFiltered(activeEntry) ? (activeEntry?.total ?? null) : activeCount;

  // The same tools, gathered for a right-click on a database's row: on a row
  // this narrow the toolbar only appears on the open database, and the batch
  // flow lives behind one more click.
  function dbMenuItems(db: number): CursorMenuItem[] {
    const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
    const dbScanning = entry?.progress.status === 'scanning';
    const batchOn = db === activeDb && bulkMode;
    const items: CursorMenuItem[] = [];
    items.push(
      dbScanning
        ? {
            key: 'cancelScan',
            label: t('keyspace.cancelScan'),
            icon: <Ban size={13} aria-hidden="true" />,
            run: () => void cancelScan(profile.id, db),
          }
        : {
            key: 'rescan',
            label: t('keyspace.rescan'),
            icon: <RotateCw size={13} aria-hidden="true" />,
            // A narrowed database refreshes the view on screen; a plain one
            // walks the keyspace again.
            run: () =>
              isFiltered(entry)
                ? void refreshAfterWrite(profile.id, db)
                : void startScan(profile.id, db, false, profile.scanBatchSize),
          },
    );
    items.push({
      key: 'live',
      label: t('keyspace.liveUpdate'),
      icon: <LiveUpdateIcon size={13} />,
      run: () => toggleLive(db),
    });
    if (!profile.readOnly) {
      items.push({
        key: 'newKey',
        label: t('keyspace.newKey'),
        icon: <Plus size={13} aria-hidden="true" />,
        run: () => openCreateKey(''),
      });
    }
    items.push({
      key: 'bulk',
      label: t(batchOn ? 'keyspace.bulkSelectExit' : 'keyspace.bulkSelect'),
      icon: <ListChecks size={13} aria-hidden="true" />,
      run: () => (batchOn ? toggleBulk() : enterBatchOn(db)),
    });
    // Selecting is always readable here: it opens the flow on this row's own
    // terms. Clearing is only worth an entry once this row has boxes on.
    items.push({
      key: 'selectAll',
      label: t('batch.selectAll'),
      icon: <CheckSquare size={13} aria-hidden="true" />,
      run: () => selectAllOn(db),
    });
    if (batchOn) {
      items.push({
        key: 'clearSelection',
        label: t('batch.clear'),
        icon: <X size={13} aria-hidden="true" />,
        run: () => clearOn(db),
      });
    }
    if (!profile.readOnly) {
      items.push({
        key: 'flush',
        label: t('keyspace.flush'),
        icon: <Trash2 size={13} aria-hidden="true" />,
        danger: true,
        run: () => {
          setActiveDb(profile.id, db);
          setFlushOpen(true);
        },
      });
    }
    return items;
  }

  // One database as a row in the list: the caret that folds it, the glyph, its
  // name and size, and — on the row the panel acts on — the tools that act on it.
  function renderDbNode(db: number) {
    const isExpanded = expandedDbs.includes(db);
    const isActive = db === activeDb;
    const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
    const scanned =
      entry?.progress.total ??
      (isSettled(entry?.progress.status) ? entry?.progress.scanned : null);
    // A narrowed database counts what its terms keep, not the keyspace behind
    // them; otherwise prefer a freshly scanned total, and fall back to the
    // server's `INFO keyspace` count so every db is labeled even when closed.
    const count = isFiltered(entry)
      ? (entry?.total ?? null)
      : (scanned ?? dbSizes?.[db] ?? null);
    return (
      <div key={db} className="db-node" role="treeitem" aria-expanded={isExpanded}>
        <div
          tabIndex={0}
          className={`db-row${isActive ? ' db-row--active' : ''}${
            isExpanded ? ' db-row--open' : ''
          }`}
          onClick={() => onDbRowClick(db)}
          onContextMenu={(event) => {
            event.preventDefault();
            setDbMenu({ db, x: event.clientX, y: event.clientY });
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) {
              return;
            }
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onDbRowClick(db);
            }
          }}
        >
          <button
            type="button"
            className="db-row__chevron"
            aria-label={t('keyspace.expandCollapse')}
            aria-expanded={isExpanded}
            onClick={(event) => {
              event.stopPropagation();
              onDbChevronClick(db, isExpanded);
            }}
          >
            <Caret open={isExpanded} />
          </button>
          {/* A database keeps a record of having been opened: the glyph fills
              once its keyspace has been read, so a long list of numbers says
              which ones hold something already browsed. */}
          <span
            className={`db-row__icon${
              entry?.scanRequestedFor != null ? ' db-row__icon--visited' : ''
            }`}
          >
            <DbGlyph
              size={dbIconSize}
              visited={entry?.scanRequestedFor != null}
              image={dbIconImage}
              color={dbIconColor}
            />
          </span>
          <span className="db-row__name mono">{dbLabel(profile, db)}</span>
          {count !== null && count !== undefined ? (
            <span className={`db-row__count mono${isActive ? ' db-row__count--inline' : ''}`}>
              {count}
            </span>
          ) : null}
          {isActive ? (
            <div
              className="db-row__tools"
              role="toolbar"
              aria-label={t('keyspace.dbTools', { db })}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {renderSavedTools(db)}
            </div>
          ) : null}
        </div>
        {isExpanded ? renderExpanded(db) : null}
      </div>
    );
  }

  // The tools that act on one database: stop or rescan it, watch it, add a key,
  // empty it. In list mode they ride on the active row; the picker lifts the very
  // same set into its bar, so neither presentation has a tool the other lacks.
  function renderDbTools(db: number) {
    const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
    const dbScanning = entry?.progress.status === 'scanning';
    const dbLive = liveDbs.has(db);
    return (
      <>
        {dbScanning ? (
          <button
            type="button"
            className="db-row__tool"
            aria-label={t('keyspace.cancelScan')}
            data-tooltip={t('keyspace.cancelScan')}
            onClick={() => void cancelScan(profile.id, db)}
          >
            <Ban size={12} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="db-row__tool"
            aria-label={t('keyspace.rescan')}
            data-tooltip={t('keyspace.rescan')}
            onClick={() =>
              // A narrowed database refreshes the view on screen — the same term
              // over the same index — rather than rescanning the whole keyspace.
              isFiltered(entry)
                ? void refreshAfterWrite(profile.id, db)
                : void startScan(profile.id, db, false, profile.scanBatchSize)
            }
          >
            <RotateCw size={12} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className={`db-row__tool${dbLive ? ' db-row__tool--on' : ''}`}
          aria-pressed={dbLive}
          aria-label={t('keyspace.liveUpdate')}
          data-tooltip={t('keyspace.liveUpdate')}
          onClick={() => toggleLive(db)}
        >
          <LiveUpdateIcon size={12} />
        </button>
        {!profile.readOnly ? (
          <button
            type="button"
            className="db-row__tool"
            aria-label={t('keyspace.newKey')}
            data-tooltip={t('keyspace.newKey')}
            onClick={() => openCreateKey('')}
          >
            <Plus size={12} aria-hidden="true" />
          </button>
        ) : null}
        {/* The drawer closes the set: the batch flow and emptying the database
            live here, out of the filter field. */}
        <DbMoreMenu
          bulkMode={bulkMode}
          allSelected={allRowsSelected}
          onToggleBulk={toggleBulk}
          onSelectAll={selectAllView}
          onClearSelection={clearSelection}
          onFlush={profile.readOnly ? undefined : () => setFlushOpen(true)}
        />
      </>
    );
  }

  // A saved shelf has no scan or write tools: its db row keeps a refresh and
  // an overflow for emptying that one shelf, both re-reading from storage.
  function renderSavedTools(db: number) {
    const mode = keyModes[db] ?? 'keys';
    if (mode === 'keys') {
      return renderDbTools(db);
    }
    return (
      <>
        <button
          type="button"
          className="db-row__tool"
          aria-label={t('keyspace.savedRefresh')}
          data-tooltip={t('keyspace.savedRefresh')}
          onClick={() => void useSavedKeysStore.getState().load(profile.id)}
        >
          <RotateCw size={12} aria-hidden="true" />
        </button>
        <SavedShelfMoreMenu
          connectionId={profile.id}
          db={db}
          mode={mode}
          onRefresh={() => void useSavedKeysStore.getState().load(profile.id)}
        />
      </>
    );
  }

  // One database's filter row: the terms it is browsed with. Every expanded
  // database keeps its own, so switching never rewrites another one's. The
  // picker folds this whole row into its single search field.
  function renderFilterRow(db: number) {
    const current = db === activeDb;
    const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
    return (
      <DbFilterRow
        connectionId={profile.id}
        db={db}
        search={entry?.search ?? ''}
        filterType={entry?.filterType ?? null}
        exact={entry?.exact === true}
        glob={entry?.glob === true}
        defaultPattern={profile.defaultKeyPattern ?? '*'}
        current={current}
        onFilterCommit={forgetFlatFetch}
      />
    );
  }

  // How far one database's scan has got, drawn the way a file read is drawn: a
  // bar for the whole, the share of it filled, and the two counts behind that
  // figure. The list mode keeps this under the filter row it belongs to; the
  // picker shows it as the list's first line. There is no action beside it — a
  // scan that stops short keeps going on its own, batch after batch, so the
  // bar closes once the index is whole.
  function renderTally(db: number) {
    const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
    const dbProgress = entry?.progress ?? idleProgress();
    const whole = dbProgress.complete || dbProgress.status === 'ready';
    // A whole index needs no tally: the line leaves the layout the moment the
    // scan finishes rather than sitting there at 100% for the rest of the
    // session, with the tree it describes right below it.
    if (whole) {
      return null;
    }
    const total = dbProgress.total ?? 0;
    const read = total > 0 ? Math.round((dbProgress.scanned / total) * 100) : 0;
    // A scan that has read the seeded count is not done until its cursors run
    // out, so the bar only closes on the finished index.
    const percent = Math.min(read, 99);
    // Stopped either way — the guard's "stop here" or the reader's own press —
    // the ring beside the bar becomes the way back into the scan. A cancelled
    // or failed scan has no cursor left to carry on from, so it gets no ring.
    const held = entry?.guard != null || entry?.suspended === true;
    const trackable = dbProgress.status === 'scanning' || dbProgress.status === 'paused';
    return (
      <div className="db-loadbar">
        <div className="db-loadbar__meter">
          <Progress
            className="db-loadbar__bar"
            percent={percent}
            showInfo={false}
            size="small"
            status="normal"
          />
          <span className="db-loadbar__pct mono">{percent}%</span>
          {trackable ? (
            <ScanToggle
              percent={percent}
              paused={held}
              guard={entry?.guard ?? null}
              onPause={() => pauseScan(profile.id, db)}
              onResume={() => resumeScan(profile.id, db)}
              onQuiet={(forever) => resumeScanQuietly(profile.id, db, forever)}
            />
          ) : null}
        </div>
        {/* Two inks: the words name the figure, the figures are the figure. */}
        <span className="db-loadbar__count">
          {t('keyspace.keysLoadedLabel')}
          <span className="db-loadbar__num mono">
            {dbProgress.scanned.toLocaleString()}
          </span>
          {t('keyspace.keysLoadedOf')}
          <span className="db-loadbar__num mono">{total.toLocaleString()}</span>
        </span>
        {dbProgress.truncated ? (
          <span className="db-loadbar__warn">{t('keyspace.scanTruncated')}</span>
        ) : null}
      </div>
    );
  }

  // Both blocks in order, for a database's row in the list.
  function renderFilters(db: number) {
    return (
      <>
        {renderFilterRow(db)}
        {renderTally(db)}
      </>
    );
  }

  // A window that runs out asks for what sits behind it: the next page of the
  // index. A scan the index has not finished reading needs no asking — the
  // store keeps pulling batches on its own.
  function pullRows(db: number) {
    const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
    if (!entry || entry.loadingRows || entry.progress.status === 'scanning') {
      return;
    }
    // Everything the index holds is already on screen: the rows behind it only
    // appear as the scan reads more keys, and that landing re-arms the end.
    if (entry.total !== null && entry.rows.length >= entry.total) {
      return;
    }
    void applyView(profile.id, db, true);
  }

  // The keys themselves: the flat result list when a filter is committed or the
  // connection browses flat, the prefix tree otherwise.
  function renderKeys(db: number) {
    const current = db === activeDb;
    const entry = useKeyspaceStore.getState().dbs[`${profile.id}:${db}`];
    const dbRows = entry?.rows ?? [];
    const dbProgress = entry?.progress ?? idleProgress();
    const dbScanning = dbProgress.status === 'scanning';
    // Whether anything lies behind the window: another page of the index or of
    // the search, or a scan batch whose keys the index has not read yet. The
    // window follows this on its own as the reader reaches its end.
    const moreRows = entry
      ? isFiltered(entry)
        ? !entry.searchExhausted
        : entry.total === null ||
          dbRows.length < entry.total ||
          (dbProgress.status === 'paused' && dbProgress.scanned < (dbProgress.total ?? 0))
      : false;
    // The connection's view choice decides the presentation of every filter.
    // A type filter no longer forces flat: its rows carry their types, and the
    // store groups them into a local tree when this connection browses one.
    const showFlatList = flatBrowse;
    return showFlatList ? (
      <div className="db-tree" role="group">
        {dbRows.length > 0 ? (
          <SearchTree
            connectionId={profile.id}
            db={db}
            rows={dbRows}
            delimiter={delimiter}
            readOnly={profile.readOnly}
            batchEnabled={current && bulkMode}
            query={entry?.search ?? ''}
            flat
            hasMore={moreRows}
            loadingMore={Boolean(entry?.loadingRows) || dbScanning}
            onLoadMore={() => pullRows(db)}
            onEnterBatch={() => enterBatchOn(db)}
            onExitBatch={toggleBulk}
            onSelectAll={() => selectAllOn(db)}
            onClearSelection={() => clearOn(db)}
            onActOn={(keys, section, seed) => actOnKeys(db, keys, section, seed)}
            onKeyOp={(op, key, keyType) => openKeyOp(db, op, key, keyType)}
            onSelectRow={(keys) => {
              enterBatchOn(db);
              useBatchStore.getState().selectKeys(profile.id, db, keys, true);
            }}
          />
        ) : (
          <p className="keyspace__empty">
            {isSettled(dbProgress.status)
              ? t('keyspace.emptyFiltered')
              : t('keyspace.statusIdle')}
          </p>
        )}
        {entry && dbRows.length > 0 ? (
          <footer className="keyspace__foot">
            {/* The window pages itself in; this line only says where it stands. */}
            {entry.loadingRows ? (
              <Loader2 size={13} className="spin" aria-hidden="true" />
            ) : null}
            <p className="keyspace__count mono">
              {t('keyspace.showing', {
                loaded: dbRows.length.toLocaleString(),
                // Only a complete match set is a count; before that the list
                // is a prefix of it.
                total:
                  entry.total !== null
                    ? entry.total.toLocaleString()
                    : `${dbRows.length.toLocaleString()}+`,
              })}
            </p>
            {entry.rowsHeld !== null ? (
              // The window stopped paging itself at its guard; this line states
              // why and hands the next page back to the reader.
              <>
                <span className="keyspace__guard-text">
                  {t('keyspace.guardLoaded', {
                    num: entry.rowsHeld.toLocaleString(),
                  })}
                </span>
                <button
                  type="button"
                  className="keyspace__guard"
                  onClick={() => resumeRows(profile.id, db)}
                >
                  {t('keyspace.guardLoadMore')}
                </button>
              </>
            ) : null}
          </footer>
        ) : null}
      </div>
    ) : (
      <div className="db-tree" role="group">
        {isFiltered(entry) && entry?.total === 0 ? (
          <p className="keyspace__empty">{t('keyspace.emptyFiltered')}</p>
        ) : (
          <KeyTree
            connectionId={profile.id}
            db={db}
            delimiter={delimiter}
            readOnly={profile.readOnly}
            batchEnabled={current && bulkMode}
            onCreateKey={openCreateKey}
            onEnterBatch={() => enterBatchOn(db)}
            onExitBatch={toggleBulk}
            onSelectAll={() => selectAllOn(db)}
            onClearSelection={() => clearOn(db)}
            onActOn={(node, section) => actOnRow(db, node, section)}
            onKeyOp={(op, key, keyType) => openKeyOp(db, op, key, keyType)}
            onSelectRow={(node) => selectRowOn(db, node)}
          />
        )}
      </div>
    );
  }

  // Both blocks in order, for a database's row in the list.
  function renderExpanded(db: number) {
    const mode = keyModes[db] ?? 'keys';
    return (
      <ExpandedShelf>
        {mode === 'keys' ? (
          <>
            {renderFilters(db)}
            {renderKeys(db)}
          </>
        ) : null}
        <DbKeyModes
          connectionId={profile.id}
          db={db}
          mode={mode}
          onModeChange={(next) => setKeyModes((previous) => ({ ...previous, [db]: next }))}
          onOpenKey={(targetDb, key) => selectKey(profile.id, targetDb, key)}
          onOpenKeyWindow={runtime.status === 'connected' ? detachKey : undefined}
        />
      </ExpandedShelf>
    );
  }

  return (
    <section
      className={`keyspace${profile.color ? ' keyspace--marked' : ''}`}
      style={markerStyle(profile.color)}
      aria-label={t('keyspace.title')}
    >
      <div
        className={`scan-progress${lineVisible ? '' : ' scan-progress--settled'}${scanning && percent === null ? ' scan-progress--indeterminate' : ''}`}
        role="progressbar"
        aria-label={t('keyspace.title')}
        aria-valuenow={percent ?? undefined}
        aria-valuemin={percent === null ? undefined : 0}
        aria-valuemax={percent ?? undefined}
      >
        <div className="scan-progress__fill" style={{ width: `${percent ?? 30}%` }} />
      </div>

      {error ? <p className="keyspace__error">{error}</p> : null}

      <div
        className="keyspace__split"
        ref={splitRef}
        style={treeWidth ? ({ '--keytree-w': `${treeWidth}px` } as CSSProperties) : undefined}
      >
        <div className="keyspace__browse">
          {picker ? (
            <div className="keyspace__single">
              <div
                className={`keyspace__head${
                  (keyModes[activeDb] ?? 'keys') === 'keys' ? '' : ' keyspace__head--saved'
                }`}
              >
                <div className="keyspace__dbhead">
                  <Dropdown
                    trigger={['click']}
                    placement="bottomLeft"
                    menu={{
                      selectable: true,
                      selectedKeys: [String(activeDb)],
                      items: pickable.map((db) => ({
                        key: String(db),
                        label: (
                          <span className="dbpick__row">
                            <span className="mono">{dbLabel(profile, db)}</span>
                            {dbSizes?.[db] === undefined ? null : (
                              <span className="dbpick__count mono">{dbSizes[db]}</span>
                            )}
                          </span>
                        ),
                      })),
                      onClick: ({ key }) => setActiveDb(profile.id, Number(key)),
                    }}
                  >
                    <button
                      type="button"
                      className="keyspace__dbpick"
                      aria-label={t('keyspace.pickDb')}
                    >
                      <span
                        className={`keyspace__dbpick-icon${
                          activeEntry?.scanRequestedFor != null
                            ? ' keyspace__dbpick-icon--visited'
                            : ''
                        }`}
                        aria-hidden="true"
                      >
                        <DbGlyph
                          size={dbIconSize}
                          visited={activeEntry?.scanRequestedFor != null}
                          image={dbIconImage}
                          color={dbIconColor}
                        />
                      </span>
                      <span className="keyspace__dbpick-name mono">
                        {dbLabel(profile, activeDb)}
                      </span>
                      {activeViewCount === null ? null : (
                        <span className="keyspace__dbpick-count mono">{activeViewCount}</span>
                      )}
                      <ChevronsUpDown size={13} aria-hidden="true" />
                    </button>
                  </Dropdown>
                  <div
                    className="keyspace__dbhead-tools"
                    role="toolbar"
                    aria-label={t('keyspace.dbTools', { db: activeDb })}
                  >
                    {renderSavedTools(activeDb)}
                  </div>
                </div>
                {(keyModes[activeDb] ?? 'keys') === 'keys' ? renderFilterRow(activeDb) : null}
              </div>
              <div className="keyspace__single-body">
                {(keyModes[activeDb] ?? 'keys') === 'keys' ? renderTally(activeDb) : null}
                {(keyModes[activeDb] ?? 'keys') === 'keys' ? renderKeys(activeDb) : null}
                <DbKeyModes
                  connectionId={profile.id}
                  db={activeDb}
                  mode={keyModes[activeDb] ?? 'keys'}
                  onModeChange={(next) =>
                    setKeyModes((previous) => ({ ...previous, [activeDb]: next }))
                  }
                  onOpenKey={(targetDb, key) => selectKey(profile.id, targetDb, key)}
                  onOpenKeyWindow={runtime.status === 'connected' ? detachKey : undefined}
                />
              </div>
            </div>
          ) : (
            <div className="keyspace__dbs" role="tree" aria-label={t('keyspace.dbLabel')}>
              {visible.map((db) => renderDbNode(db))}
            </div>
          )}
        </div>

        <div
          className="keyspace__resizer"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={beginResize}
          onPointerMove={onResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
        />

        {selected || (!single && openTabs > 0) ? (
          <ValuePanel
            profile={profile}
            // Only a live session has a value a window could show.
            onDetach={runtime.status === 'connected' ? detachKey : undefined}
          />
        ) : (
          <aside className="value-panel value-panel--empty" aria-label={t('value.title')}>
            <p>{t('keyspace.selectKeyHint')}</p>
          </aside>
        )}

        {/* Batch actions float over the right-hand detail column instead of
            crowding the top of the browse tree. Shown while a live selection
            exists, and kept open after a run so its result can be read. */}
        {bulkMode && (batchCount > 0 || batchProgress) ? (
          <div className="batch-bar-dock">
            <BatchBar
              profile={profile}
              databases={databases}
              currentDb={activeDb}
              label={committedSearch.trim()}
              onClose={() => {
                clearBatch(profile.id, activeDb);
                dismissBatch(profile.id, activeDb);
              }}
            />
          </div>
        ) : null}

        {/* The database row a right-click opened on: the row's own tools, the
            batch flow, and emptying it. */}
        {dbMenu ? (
          <CursorMenu
            x={dbMenu.x}
            y={dbMenu.y}
            items={dbMenuItems(dbMenu.db)}
            onClose={() => setDbMenu(null)}
            ariaLabel={t('keyspace.dbTools', { db: dbMenu.db })}
          />
        ) : null}

        {/* The corner window: the newest bulk runs and whatever the backend is
            still working on, above the export/import strip, which names the
            file each of its jobs is on. Out of the batch bar's way, so a long
            run never covers the keys being browsed. */}
        <div className="archive-dock">
          <TaskDock connectionId={profile.id} />
          <ArchiveJobs connectionId={profile.id} inline />
        </div>
      </div>

      <NewKeyDialog
        connectionId={profile.id}
        db={activeDb}
        databases={databases}
        open={newKeyOpen}
        initialName={newKeyName}
        onClose={() => setNewKeyOpen(false)}
        onCreated={(db, key) => {
          setNewKeyOpen(false);
          selectKey(profile.id, db, key);
          // The write already landed in the backend index, so this only re-reads
          // what is on screen — no rescan, and open folders keep their shape.
          void refreshAfterWrite(profile.id, db);
        }}
        onImport={() => {
          setNewKeyOpen(false);
          setImportOpen(true);
        }}
      />
      <ImportKeysDialog
        profile={profile}
        databases={databases}
        defaultDb={activeDb}
        open={importOpen}
        onClose={() => setImportOpen(false)}
      />
      <FlushDbDialog
        connectionId={profile.id}
        db={activeDb}
        keyCount={activeCount}
        open={flushOpen}
        onClose={() => setFlushOpen(false)}
        onFlushed={() => useBatchStore.getState().clear(profile.id, activeDb)}
      />
      {/* One key at a time: the dialog a row menu asked for, mounted once for
          every database this connection shows. */}
      <KeyOpsDialogs profile={profile} request={keyOp} onClose={() => setKeyOp(null)} />
      <UnsavedCloseDialog
        open={detachAsk !== null}
        message={t('value.unsavedBody', { name: detachAsk?.key ?? '' })}
        onCancel={() => setDetachAsk(null)}
        onConfirm={() => {
          const ask = detachAsk;
          setDetachAsk(null);
          if (ask) {
            runDetach(ask.db, ask.key);
          }
        }}
      />
    </section>
  );
}
