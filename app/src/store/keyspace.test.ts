import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type {
  IndexProgress,
  KeyPage,
  KeySearchPage,
  KeysUnderResult,
  TreeNodeView,
  TreePage,
} from '../lib/types';
import { useKeyspaceStore, type DbEntry } from './keyspace';

vi.mock('../lib/ipc', () => ({
  api: {
    keyspaceScan: vi.fn(),
    keyspaceScanMore: vi.fn(),
    keyspaceScanAll: vi.fn(),
    keyspaceDbSizes: vi.fn(),
    keyspaceCancel: vi.fn(),
    keyspaceStatus: vi.fn(),
    keyspaceList: vi.fn(),
    keyspaceTree: vi.fn(),
    keyspaceKeysUnder: vi.fn(),
    keyspaceSearch: vi.fn(),
    keyspaceFlush: vi.fn(),
    keyDeleteMany: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

function progress(overrides: Partial<IndexProgress> = {}): IndexProgress {
  return {
    scanned: 0,
    total: null,
    elapsedMs: 0,
    status: 'idle',
    complete: false,
    truncated: false,
    ...overrides,
  };
}

function page(overrides: Partial<KeyPage> = {}): KeyPage {
  return {
    items: [{ key: 'user:42:name', keyType: null, ttlMs: null, memoryBytes: null }],
    total: 1,
    db: 0,
    progress: progress(),
    ...overrides,
  };
}

const node = (segment: string, prefix: string, keyCount: number, isKey = false): TreeNodeView => ({
  segment,
  prefix,
  keyCount,
  isKey,
});

/** One windowed tree level, as the backend now returns it. */
function treePage(nodes: TreeNodeView[], hasMore = false, total?: number | null): TreePage {
  return { nodes, hasMore, offset: 0, total };
}

/** The tree-page window size the store requests (mirrors `TREE_LEVEL_PAGE`). */
const LEVEL_PAGE = 500;

/** The flat window's row guard (mirrors `LIST_GUARD`). */
const GUARD_ROWS = 200_000;

/** One tree level's child guard (mirrors `LEVEL_GUARD`). */
const GUARD_CHILDREN = 100_000;

function keysUnder(keys: string[], truncated = false): KeysUnderResult {
  return { keys, truncated };
}

function searchPage(
  items: KeySearchPage['items'],
  cursor = 0,
  exhausted = true,
): KeySearchPage {
  return { items, cursor, exhausted, db: 0 };
}

const dbEntry = (id: string, db: number) => useKeyspaceStore.getState().dbs[`${id}:${db}`];
const conn = (id: string) => useKeyspaceStore.getState().conns[id];

describe('keyspace store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKeyspaceStore.setState({ conns: {}, dbs: {}, dbSizes: {} });
  });

  it('ensureConn seeds active state and an idle entry for the default database', () => {
    useKeyspaceStore.getState().ensureConn('a', 3);
    expect(conn('a')?.activeDb).toBe(3);
    // No database is auto-expanded on connect; the user opens one to browse.
    expect(conn('a')?.expandedDbs).toEqual([]);
    expect(conn('a')?.selectedKey).toBeNull();
    expect(dbEntry('a', 3)?.scanRequestedFor).toBeNull();
    expect(dbEntry('a', 3)?.progress).toEqual(progress());
    expect(dbEntry('a', 3)?.rows).toEqual([]);
  });

  it('loadDbSizes records each database key count', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([
      { db: 0, keys: 12 },
      { db: 1, keys: 340 },
    ]);

    await useKeyspaceStore.getState().loadDbSizes('a');

    expect(api.keyspaceDbSizes).toHaveBeenCalledWith('a');
    expect(useKeyspaceStore.getState().dbSizes.a).toEqual({ 0: 12, 1: 340 });
  });

  it('ensureConn is idempotent and never overwrites existing state', () => {
    useKeyspaceStore.getState().ensureConn('a', 3);
    useKeyspaceStore.getState().setActiveDb('a', 5);
    useKeyspaceStore.getState().ensureConn('a', 0);
    expect(conn('a')?.activeDb).toBe(5);
  });

  it('setActiveDb makes a database active and expands it', () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().setActiveDb('a', 2);
    expect(conn('a')?.activeDb).toBe(2);
    expect(conn('a')?.expandedDbs).toEqual([2]);
    expect(dbEntry('a', 2)).toBeDefined();
  });

  it('toggleDb flips expansion without stealing active focus', () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().toggleDb('a', 4);
    expect(conn('a')?.activeDb).toBe(0);
    expect(conn('a')?.expandedDbs).toEqual([4]);
    useKeyspaceStore.getState().toggleDb('a', 4);
    expect(conn('a')?.expandedDbs).toEqual([]);
  });

  it('startScan records the requested database, passing the default batch limit', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: { ...state.dbs, 'a:2': { ...dbEntry('a', 2)!, rows: [], total: 0 } },
    }));
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'scanning', scanned: 0 }));

    await useKeyspaceStore.getState().startScan('a', 2);

    // No explicit limit → the store supplies its segmented-scan default (10000).
    expect(api.keyspaceScan).toHaveBeenCalledWith('a', 2, 10000);
    expect(dbEntry('a', 2)?.scanRequestedFor).toBe(2);
    expect(dbEntry('a', 2)?.progress.status).toBe('scanning');
  });

  it('startScan honors an explicit per-batch limit', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'paused' }));

    await useKeyspaceStore.getState().startScan('a', 0, false, 5000);

    expect(api.keyspaceScan).toHaveBeenCalledWith('a', 0, 5000);
  });

  it('startScan keeps a terminal event that lands before the invoke resolves', async () => {
    // Regression: a tiny database can finish scanning before the keyspace_scan
    // invoke returns its stale "scanning" snapshot; that late result must not
    // clobber the ready progress back to scanning (leaving the UI stuck).
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(page());
    let resolveScan: (value: ReturnType<typeof progress>) => void = () => {};
    vi.mocked(api.keyspaceScan).mockImplementation(
      () => new Promise((resolve) => { resolveScan = resolve; }),
    );

    const scan = useKeyspaceStore.getState().startScan('a', 0);
    await useKeyspaceStore.getState().applyProgress('a', 0, progress({ status: 'ready', scanned: 1, total: 1, complete: true }));
    resolveScan(progress({ status: 'scanning', scanned: 0 }));
    await scan;

    expect(dbEntry('a', 0)?.progress.status).toBe('ready');
    expect(dbEntry('a', 0)?.rows).toHaveLength(1);
  });

  it('scanMore continues a paused scan by one batch', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: { ...state.dbs, 'a:0': { ...dbEntry('a', 0)!, progress: progress({ status: 'paused' }) } },
    }));
    vi.mocked(api.keyspaceScanMore).mockResolvedValue(progress({ status: 'paused', scanned: 20000 }));

    await useKeyspaceStore.getState().scanMore('a', 0, 5000);

    expect(api.keyspaceScanMore).toHaveBeenCalledWith('a', 0, 5000);
    expect(dbEntry('a', 0)?.progress.scanned).toBe(20000);
  });

  it('a settled scan batch grows the index without rebuilding the window', async () => {
    // A batch the list pulls on its own grows the index under a reader who was
    // already at the end of it. Rebuilding page one there would throw them back
    // to the top of a list they had scrolled through, so the window stays put
    // and only the size it pages against follows the new index — the reader is
    // still at the end, so the next page is pulled right behind it.
    useKeyspaceStore.getState().ensureConn('a', 0);
    const rows = Array.from({ length: 200 }, (_, index) => ({
      key: `k${index}`,
      keyType: null,
      ttlMs: null,
      memoryBytes: null,
    }));
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          ...dbEntry('a', 0)!,
          rows,
          total: 10000,
          progress: progress({ status: 'paused', scanned: 10000, total: 50000 }),
        },
      },
    }));
    vi.mocked(api.keyspaceScanMore).mockResolvedValue(
      progress({ status: 'paused', scanned: 20000, total: 50000 }),
    );

    await useKeyspaceStore.getState().scanMore('a', 0, 10000);
    // The batch's own progress event lands behind the command; the duplicate
    // terminal event must not rebuild the window a second time.
    await useKeyspaceStore.getState().applyProgress(
      'a',
      0,
      progress({ status: 'paused', scanned: 20000, total: 50000 }),
    );

    expect(api.keyspaceList).not.toHaveBeenCalled();
    expect(dbEntry('a', 0)?.total).toBe(20000);
    expect(dbEntry('a', 0)?.rows).toHaveLength(200);
    expect(dbEntry('a', 0)?.rows[0]?.key).toBe('k0');
  });

  it('re-reads the open tree levels behind a continued batch', async () => {
    // The rows a level holds do not change while the index grows, so nothing
    // re-renders them into the new counts: only asking the level again does.
    useKeyspaceStore.getState().ensureConn('c', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'c:0': {
          ...dbEntry('c', 0)!,
          treeByPrefix: {
            '': { nodes: [node('test', 'test:', 10)], hasMore: false, loaded: 1 },
          },
          progress: progress({ status: 'paused', scanned: 10000 }),
        },
      },
    }));
    vi.mocked(api.keyspaceScanMore).mockResolvedValue(
      progress({ status: 'paused', scanned: 20000 }),
    );
    vi.mocked(api.keyspaceTree).mockResolvedValue(treePage([node('test', 'test:', 40)]));

    await useKeyspaceStore.getState().scanMore('c', 0, 10000);

    expect(api.keyspaceTree).toHaveBeenCalledWith('c', 0, '', ':', 0, LEVEL_PAGE, undefined);
    expect(dbEntry('c', 0)?.treeByPrefix['']?.nodes[0]?.keyCount).toBe(40);
  });

  it('keeps pulling paused batches on its own until the index is whole', async () => {
    // Opening a database is the only request the scan needs: every batch that
    // lands paused pulls the next one, so the folder counts behind it stop
    // reading a fraction of the keyspace.
    useKeyspaceStore.getState().ensureConn('d', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'd:0': {
          ...dbEntry('d', 0)!,
          rows: [{ key: 'k0', keyType: null, ttlMs: null, memoryBytes: null }],
          total: 10000,
          progress: progress({ status: 'paused', scanned: 10000, total: 101029 }),
        },
      },
    }));
    vi.mocked(api.keyspaceScanMore)
      .mockResolvedValueOnce(progress({ status: 'paused', scanned: 30012, total: 101029 }))
      .mockResolvedValueOnce(progress({ status: 'ready', scanned: 101029, total: 101029 }));

    await useKeyspaceStore.getState().scanMore('d', 0, 10000);

    await vi.waitFor(() => expect(api.keyspaceScanMore).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(dbEntry('d', 0)?.progress.status).toBe('ready'));
    expect(dbEntry('d', 0)?.progress.scanned).toBe(101029);
    expect(dbEntry('d', 0)?.total).toBe(101029);
    expect(api.keyspaceScanMore).toHaveBeenCalledTimes(2);
  });

  it('stops pulling when a batch reads nothing the index did not already hold', async () => {
    // A paused batch that grew the index by nothing cannot be making progress;
    // spinning on it would hammer the server without ever finishing.
    useKeyspaceStore.getState().ensureConn('e', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'e:0': { ...dbEntry('e', 0)!, progress: progress({ status: 'paused', scanned: 10000 }) },
      },
    }));
    vi.mocked(api.keyspaceScanMore).mockResolvedValue(
      progress({ status: 'paused', scanned: 10000 }),
    );

    await useKeyspaceStore.getState().scanMore('e', 0, 10000);
    await Promise.resolve();

    expect(api.keyspaceScanMore).toHaveBeenCalledTimes(1);
    expect(dbEntry('e', 0)?.progress.status).toBe('paused');
  });

  it('stops a catch-up at a million keys and asks before growing the index', async () => {
    // The index is the cost: every key name stays in memory and is re-copied
    // by each seal, so the scan does not keep going past the guard on its own.
    useKeyspaceStore.getState().ensureConn('g', 0);
    // Opening the database re-arms the catch-up the way the panel does.
    useKeyspaceStore.getState().setActiveDb('g', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'g:0': {
          ...dbEntry('g', 0)!,
          progress: progress({ status: 'scanning', scanned: 1_000_000 }),
        },
      },
    }));
    vi.mocked(api.keyspaceList).mockResolvedValueOnce(
      page({ progress: progress({ status: 'paused', scanned: 1_000_000, total: 10_000_000 }) }),
    );

    await useKeyspaceStore
      .getState()
      .applyProgress(
        'g',
        0,
        progress({ status: 'paused', scanned: 1_000_000, total: 10_000_000 }),
      );

    expect(api.keyspaceScanMore).not.toHaveBeenCalled();
    expect(dbEntry('g', 0)?.guard).toBe(1_000_000);
    // The scan is only paused: its cursor is still saved behind the question.
    expect(dbEntry('g', 0)?.progress.status).toBe('paused');
  });

  it('continues a guarded scan and asks again at twice the figure', async () => {
    useKeyspaceStore.getState().ensureConn('g', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'g:0': {
          ...dbEntry('g', 0)!,
          guard: 1_000_000,
          progress: progress({ status: 'paused', scanned: 1_000_000, total: 10_000_000 }),
        },
      },
    }));
    vi.mocked(api.keyspaceScanMore).mockResolvedValue(
      progress({ status: 'paused', scanned: 3_000_000, total: 10_000_000 }),
    );

    useKeyspaceStore.getState().resumeScan('g', 0);
    expect(dbEntry('g', 0)?.guard).toBeNull();

    // The batch lands past the doubled figure, so it stops and asks again
    // instead of pulling another one.
    await vi.waitFor(() => expect(dbEntry('g', 0)?.guard).toBe(3_000_000));
    expect(api.keyspaceScanMore).toHaveBeenCalledTimes(1);
  });

  it('leaves a guarded scan where it stopped when the reader holds it', () => {
    useKeyspaceStore.getState().ensureConn('g', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'g:0': {
          ...dbEntry('g', 0)!,
          guard: 1_000_000,
          progress: progress({ status: 'paused', scanned: 1_000_000 }),
        },
      },
    }));

    useKeyspaceStore.getState().pauseScan('g', 0);

    expect(dbEntry('g', 0)?.guard).toBeNull();
    // "Stop here" is a pause: the cursor stays with the backend and the panel
    // offers to carry on from it.
    expect(dbEntry('g', 0)?.suspended).toBe(true);
    expect(dbEntry('g', 0)?.progress.status).toBe('paused');
    expect(api.keyspaceScanMore).not.toHaveBeenCalled();
    expect(api.keyspaceCancel).not.toHaveBeenCalled();
  });

  it('carries on past the figure it stopped at when the reader comes back', async () => {
    useKeyspaceStore.getState().ensureConn('i', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'i:0': {
          ...dbEntry('i', 0)!,
          progress: progress({ status: 'paused', scanned: 1_000_000, total: 10_000_000 }),
        },
      },
    }));
    // Opening the database puts the question the way the panel does.
    useKeyspaceStore.getState().setActiveDb('i', 0);
    expect(dbEntry('i', 0)?.guard).toBe(1_000_000);

    useKeyspaceStore.getState().pauseScan('i', 0);
    vi.mocked(api.keyspaceScanMore).mockResolvedValue(
      progress({ status: 'paused', scanned: 2_500_000, total: 10_000_000 }),
    );
    useKeyspaceStore.getState().resumeScan('i', 0);

    // The batch is asked for at once instead of meeting the million again, and
    // the next question comes at twice the figure it stopped at.
    expect(api.keyspaceScanMore).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(dbEntry('i', 0)?.guard).toBe(2_500_000));
  });

  it('stops asking once the reader turns the question off for the connection', async () => {
    useKeyspaceStore.getState().ensureConn('j', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'j:0': {
          ...dbEntry('j', 0)!,
          guard: 1_000_000,
          progress: progress({ status: 'paused', scanned: 1_000_000, total: 3_000_000 }),
        },
      },
    }));
    // Every batch lands past the figure it stopped at; a muted connection keeps
    // asking the backend for the next one instead of putting the question again.
    vi.mocked(api.keyspaceScanMore).mockResolvedValue(
      progress({ status: 'paused', scanned: 2_000_000, total: 3_000_000 }),
    );

    useKeyspaceStore.getState().resumeScanQuietly('j', 0);
    expect(dbEntry('j', 0)?.guard).toBeNull();

    // The second batch reads nothing the index did not hold, which is where the
    // catch-up gives up without a question.
    await vi.waitFor(() => expect(api.keyspaceScanMore).toHaveBeenCalledTimes(2));
    expect(dbEntry('j', 0)?.guard).toBeNull();
    expect(dbEntry('j', 0)?.suspended).toBe(false);
  });

  it('writes a guard turned off for good to storage for the next run', () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    });
    useKeyspaceStore.getState().ensureConn('k', 0);

    useKeyspaceStore.getState().resumeScanQuietly('k', 0, true);

    // This answer has to outlive the window, unlike the one for a single run:
    // the next start reads it before any database is opened.
    expect(JSON.parse(stored.get('rediscat.scanGuardQuiet') ?? '[]')).toEqual(['k']);
    expect(dbEntry('k', 0)?.guard).toBeNull();
    vi.unstubAllGlobals();
  });

  it('pauses a running scan by hand and carries on from the same cursor', async () => {
    useKeyspaceStore.getState().ensureConn('h', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'h:0': {
          ...dbEntry('h', 0)!,
          progress: progress({ status: 'paused', scanned: 200_000, total: 10_000_000 }),
        },
      },
    }));

    useKeyspaceStore.getState().pauseScan('h', 0);
    expect(dbEntry('h', 0)?.suspended).toBe(true);
    expect(api.keyspaceScanMore).not.toHaveBeenCalled();

    vi.mocked(api.keyspaceScanMore).mockResolvedValue(
      progress({ status: 'paused', scanned: 1_000_000, total: 10_000_000 }),
    );

    useKeyspaceStore.getState().resumeScan('h', 0);
    expect(dbEntry('h', 0)?.suspended).toBe(false);

    await vi.waitFor(() => expect(dbEntry('h', 0)?.progress.scanned).toBe(1_000_000));
    expect(api.keyspaceScanMore).toHaveBeenCalledTimes(1);
  });

  it('keeps a hand-paused scan paused while keys and folders are clicked', async () => {
    useKeyspaceStore.getState().ensureConn('m', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'm:0': {
          ...dbEntry('m', 0)!,
          progress: progress({ status: 'paused', scanned: 200_000, total: 10_000_000 }),
        },
      },
    }));
    useKeyspaceStore.getState().pauseScan('m', 0);

    // Picking a key or a folder row only navigates; the ring beside the bar is
    // the one place that says "carry on", so neither click may pull a batch.
    useKeyspaceStore.getState().selectKey('m', 0, 'user:42');
    useKeyspaceStore.getState().focusRow('m', 0, 'node:user:');
    useKeyspaceStore.getState().setActiveDb('m', 0);
    useKeyspaceStore.getState().toggleDb('m', 0);
    useKeyspaceStore.getState().toggleDb('m', 0);

    expect(api.keyspaceScanMore).not.toHaveBeenCalled();
    expect(dbEntry('m', 0)?.suspended).toBe(true);
  });

  it('leaves the guard question open when its database is opened again', async () => {
    useKeyspaceStore.getState().ensureConn('n', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'n:0': {
          ...dbEntry('n', 0)!,
          progress: progress({ status: 'paused', scanned: 1_000_000, total: 10_000_000 }),
        },
      },
    }));
    // The guard stopped the scan: it asks at this figure until it is answered.
    useKeyspaceStore.getState().setActiveDb('n', 0);
    expect(dbEntry('n', 0)?.guard).toBe(1_000_000);

    useKeyspaceStore.getState().setActiveDb('n', 0);
    useKeyspaceStore.getState().toggleDb('n', 0);
    useKeyspaceStore.getState().toggleDb('n', 0);

    expect(api.keyspaceScanMore).not.toHaveBeenCalled();
    expect(dbEntry('n', 0)?.guard).toBe(1_000_000);
  });

  it('resumes a scan whose first batch settled through the progress stream', async () => {
    // The batch a fresh scan is asked for settles as an event, not as a command
    // result; that first settle is what has to hand the next batch back.
    useKeyspaceStore.getState().ensureConn('f', 0);
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'scanning' }));
    vi.mocked(api.keyspaceScanMore).mockResolvedValue(
      progress({ status: 'ready', scanned: 101029, total: 101029 }),
    );

    await useKeyspaceStore.getState().startScan('f', 0, false, 10000);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'f:0': { ...state.dbs['f:0']!, progress: progress({ status: 'scanning', scanned: 10000 }) },
      },
    }));

    await useKeyspaceStore
      .getState()
      .applyProgress('f', 0, progress({ status: 'paused', scanned: 30012, total: 101029 }));

    await vi.waitFor(() => expect(api.keyspaceScanMore).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(dbEntry('f', 0)?.progress.status).toBe('ready'));
  });

  it('holds a second list-driven batch while one is still in flight', async () => {
    // The end signal can re-arm more than once while a batch is out; a second
    // one would scan the same slice again and land a duplicate batch behind it.
    useKeyspaceStore.getState().ensureConn('b', 7);
    let settle: (value: IndexProgress) => void = () => {};
    vi.mocked(api.keyspaceScanMore).mockReturnValue(
      new Promise<IndexProgress>((resolve) => {
        settle = resolve;
      }),
    );

    const first = useKeyspaceStore.getState().scanMore('b', 7, 10000);
    await useKeyspaceStore.getState().scanMore('b', 7, 10000);

    expect(api.keyspaceScanMore).toHaveBeenCalledTimes(1);
    settle(progress({ status: 'paused', scanned: 20000 }));
    await first;
    expect(dbEntry('b', 7)?.progress.scanned).toBe(20000);
  });

  it('scanAll loads the remainder through the backend hard cap', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: { ...state.dbs, 'a:0': { ...dbEntry('a', 0)!, progress: progress({ status: 'paused' }) } },
    }));
    vi.mocked(api.keyspaceScanAll).mockResolvedValue(
      progress({ status: 'ready', scanned: 50000, total: 50000, complete: true, truncated: true }),
    );

    await useKeyspaceStore.getState().scanAll('a', 0);

    expect(api.keyspaceScanAll).toHaveBeenCalledWith('a', 0);
    expect(dbEntry('a', 0)?.progress.status).toBe('ready');
    expect(dbEntry('a', 0)?.progress.truncated).toBe(true);
  });

  it('scanning one database leaves another expanded database untouched', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'scanning' }));
    vi.mocked(api.keyspaceList).mockResolvedValue(page({ items: [{ key: 'db0', keyType: null, ttlMs: null, memoryBytes: null }], total: 1 }));
    await useKeyspaceStore.getState().startScan('a', 0);
    await useKeyspaceStore.getState().applyProgress('a', 0, progress({ status: 'ready', scanned: 1, total: 1, complete: true }));

    // Expand + scan a second database.
    useKeyspaceStore.getState().setActiveDb('a', 1);
    await useKeyspaceStore.getState().startScan('a', 1);

    // Database 0 keeps its indexed rows and ready status.
    expect(dbEntry('a', 0)?.progress.status).toBe('ready');
    expect(dbEntry('a', 0)?.rows.map((row) => row.key)).toEqual(['db0']);
    // Database 1 is on its own fresh scan.
    expect(dbEntry('a', 1)?.scanRequestedFor).toBe(1);
  });

  it('startScan keepLayout preserves the open tree and the inspected key', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().selectKey('a', 0, 'user:42');
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          ...dbEntry('a', 0)!,
          rows: [{ key: 'user:42', keyType: 'string', ttlMs: null, memoryBytes: null }],
          total: 1,
          treeByPrefix: { '': { nodes: [node('user', 'user', 1)], hasMore: false, loaded: 1 } },
          expanded: ['user'],
        },
      },
    }));
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'scanning' }));

    await useKeyspaceStore.getState().startScan('a', 0, true);

    expect(dbEntry('a', 0)?.rows).toHaveLength(1);
    expect(dbEntry('a', 0)?.treeByPrefix['']?.nodes).toHaveLength(1);
    expect(dbEntry('a', 0)?.expanded).toEqual(['user']);
    expect(conn('a')?.selectedKey).toEqual({ db: 0, key: 'user:42' });
    expect(conn('a')?.focusedRow).toEqual({ db: 0, id: 'key:user:42' });
    expect(dbEntry('a', 0)?.progress.status).toBe('scanning');
  });

  it('focusRow highlights a folder row and activates its database without folding', () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().toggleDb('a', 4);

    useKeyspaceStore.getState().focusRow('a', 4, 'node:user:');

    expect(conn('a')?.activeDb).toBe(4);
    expect(conn('a')?.focusedRow).toEqual({ db: 4, id: 'node:user:' });
    // Highlighting is inert: nothing collapses and no key gets inspected.
    expect(conn('a')?.expandedDbs).toEqual([4]);
    expect(conn('a')?.selectedKey).toBeNull();
  });

  it('a manual rescan drops the highlight that pointed at that database', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().selectKey('a', 0, 'user:42');
    expect(conn('a')?.focusedRow).toEqual({ db: 0, id: 'key:user:42' });
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'scanning' }));

    await useKeyspaceStore.getState().startScan('a', 0);

    expect(conn('a')?.focusedRow).toBeNull();
    expect(conn('a')?.selectedKey).toBeNull();
  });

  it('flush empties the database through the backend, then rescans it', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().selectKey('a', 0, 'stale');
    vi.mocked(api.keyspaceFlush).mockResolvedValue(undefined);
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'scanning' }));
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([]);

    const ok = await useKeyspaceStore.getState().flush('a', 0);

    expect(ok).toBe(true);
    expect(api.keyspaceFlush).toHaveBeenCalledWith('a', 0);
    expect(api.keyspaceScan).toHaveBeenCalledWith('a', 0, 10000);
    expect(conn('a')?.selectedKey).toBeNull();
    expect(dbEntry('a', 0)?.rows).toEqual([]);
  });

  it('flush surfaces backend failures on the connection', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceFlush).mockRejectedValue('read only');

    const ok = await useKeyspaceStore.getState().flush('a', 0);

    expect(ok).toBe(false);
    expect(conn('a')?.error).toBe('read only');
  });

  it('startScan surfaces IPC failures on the connection', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceScan).mockRejectedValue('handshake boom');

    await useKeyspaceStore.getState().startScan('a', 0);

    expect(conn('a')?.error).toBe('handshake boom');
  });

  it('applyProgress refreshes rows exactly when a scan settles', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(page());

    await useKeyspaceStore.getState().applyProgress('a', 0, progress({ status: 'scanning', scanned: 5 }));
    expect(api.keyspaceList).not.toHaveBeenCalled();

    await useKeyspaceStore.getState().applyProgress('a', 0, progress({ status: 'ready', scanned: 9, total: 9, complete: true }));
    expect(api.keyspaceList).toHaveBeenCalledTimes(1);

    // A steady-state event must not retrigger fetches.
    await useKeyspaceStore.getState().applyProgress('a', 0, progress({ status: 'ready', scanned: 9, total: 9, complete: true }));
    expect(api.keyspaceList).toHaveBeenCalledTimes(1);

    expect(dbEntry('a', 0)?.progress.status).toBe('ready');
    expect(dbEntry('a', 0)?.rows).toHaveLength(1);
    expect(dbEntry('a', 0)?.total).toBe(1);
  });

  it('applyProgress treats a paused scan as settled and refreshes the window', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(page());

    await useKeyspaceStore.getState().applyProgress('a', 0, progress({ status: 'paused', scanned: 10000, total: 40000 }));

    expect(api.keyspaceList).toHaveBeenCalledTimes(1);
    expect(dbEntry('a', 0)?.progress.status).toBe('paused');
  });

  it('replays a settle refresh that lands while a page is still in flight', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    const list = vi.mocked(api.keyspaceList);
    let release: (value: KeyPage) => void = () => {};
    list
      // A flat-list page one fetched mid-scan: the index is still empty.
      .mockImplementationOnce(
        () =>
          new Promise<KeyPage>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValueOnce(
        page({ total: 1, progress: progress({ status: 'ready', scanned: 1, total: 1, complete: true }) }),
      );

    const inflight = useKeyspaceStore.getState().loadRows('a', 0);
    await Promise.resolve();
    // The scan settles before that page comes back, so its refresh finds a
    // request in flight.
    await useKeyspaceStore.getState().applyProgress(
      'a',
      0,
      progress({ status: 'ready', scanned: 1, total: 1, complete: true }),
    );
    expect(list).toHaveBeenCalledTimes(1);

    release(page({ items: [], total: 0, progress: progress({ status: 'scanning' }) }));
    await inflight;

    // The empty page may not be the last word: the deferred refresh re-reads it.
    expect(list).toHaveBeenCalledTimes(2);
    expect(dbEntry('a', 0)?.rows.map((row) => row.key)).toEqual(['user:42:name']);
    expect(dbEntry('a', 0)?.progress.total).toBe(1);
  });

  it('applyProgress refills cached tree levels after a live refresh settles', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          ...dbEntry('a', 0)!,
          treeByPrefix: { '': { nodes: [node('user', 'user', 1)], hasMore: false, loaded: 1 } },
        },
      },
    }));
    vi.mocked(api.keyspaceList).mockResolvedValue(page());
    vi.mocked(api.keyspaceTree).mockResolvedValue(treePage([node('app', 'app', 2)]));

    await useKeyspaceStore.getState().applyProgress(
      'a',
      0,
      progress({ status: 'ready', scanned: 1, total: 1, complete: true }),
      ':',
    );

    expect(api.keyspaceTree).toHaveBeenCalledWith('a', 0, '', ':', 0, LEVEL_PAGE, undefined);
    expect(dbEntry('a', 0)?.treeByPrefix['']?.nodes[0].segment).toBe('app');
  });

  it('applyProgress ignores unknown connections', async () => {
    await useKeyspaceStore.getState().applyProgress('missing', 0, progress());
    expect(conn('missing')).toBeUndefined();
    expect(dbEntry('missing', 0)).toBeUndefined();
  });

  it('stops a window at its row guard and asks before the next page', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    // The guard counts rows, so the window is filled with one shared summary.
    const row = { key: 'k', keyType: null, ttlMs: null, memoryBytes: null };
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': { ...dbEntry('a', 0)!, rows: new Array(GUARD_ROWS).fill(row), total: null },
      },
    }));

    await useKeyspaceStore.getState().loadRows('a', 0, true);

    expect(api.keyspaceList).not.toHaveBeenCalled();
    expect(dbEntry('a', 0)?.rowsHeld).toBe(GUARD_ROWS);
  });

  it('pulls the next page once the reader lets the window grow', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    const row = { key: 'k', keyType: null, ttlMs: null, memoryBytes: null };
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          ...dbEntry('a', 0)!,
          rows: new Array(GUARD_ROWS).fill(row),
          rowsHeld: GUARD_ROWS,
          total: null,
        },
      },
    }));
    vi.mocked(api.keyspaceList).mockResolvedValue(page({ total: null }));

    useKeyspaceStore.getState().resumeRows('a', 0);

    expect(dbEntry('a', 0)?.rowsHeld).toBeNull();
    await vi.waitFor(() => expect(api.keyspaceList).toHaveBeenCalledTimes(1));
    expect(api.keyspaceList).toHaveBeenCalledWith(
      'a',
      0,
      expect.objectContaining({ offset: GUARD_ROWS }),
    );
  });

  it('loadRows appends the next window and tracks totals', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList)
      .mockResolvedValueOnce(page({ total: 3 }))
      .mockResolvedValueOnce({
        ...page({ total: 3 }),
        items: [{ key: 'app:config', keyType: null, ttlMs: null, memoryBytes: null }],
      });

    await useKeyspaceStore.getState().loadRows('a', 0);
    await useKeyspaceStore.getState().loadRows('a', 0, true);

    expect(api.keyspaceList).toHaveBeenLastCalledWith('a', 0, expect.objectContaining({ offset: 1 }));
    expect(dbEntry('a', 0)?.rows.map((row) => row.key)).toEqual(['user:42:name', 'app:config']);
    expect(dbEntry('a', 0)?.total).toBe(3);
  });

  it('a later list refresh replaces the totals the bulk toggle compares against', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    const settled = (keys: number) =>
      progress({ scanned: keys, total: keys, status: 'ready', complete: true });
    vi.mocked(api.keyspaceList)
      .mockResolvedValueOnce(page({ total: 4, progress: settled(4) }))
      .mockResolvedValueOnce(
        page({
          total: 2,
          progress: settled(2),
          items: [
            { key: 'zset_1:3', keyType: null, ttlMs: null, memoryBytes: null },
            { key: 'zset_1:4', keyType: null, ttlMs: null, memoryBytes: null },
          ],
        }),
      );

    await useKeyspaceStore.getState().loadRows('a', 0);
    expect(dbEntry('a', 0)?.progress.total).toBe(4);

    // A batch delete leaves that 4 behind; the refreshed list carries the live
    // index size, without which "select all" can never settle as checked.
    await useKeyspaceStore.getState().loadRows('a', 0);
    expect(dbEntry('a', 0)?.progress.total).toBe(2);
    expect(dbEntry('a', 0)?.rows.map((row) => row.key)).toEqual(['zset_1:3', 'zset_1:4']);
  });

  it('refreshAfterWrite carries the fresh totals as well as the rows and tree', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(
      page({
        total: 2,
        progress: progress({ scanned: 2, total: 2, status: 'ready', complete: true }),
      }),
    );
    vi.mocked(api.keyspaceTree).mockResolvedValue(treePage([]));
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([{ db: 0, keys: 2 }]);

    await useKeyspaceStore.getState().refreshAfterWrite('a', 0);

    expect(dbEntry('a', 0)?.progress.total).toBe(2);
    expect(useKeyspaceStore.getState().dbSizes.a).toEqual({ 0: 2 });
  });

  it('applyRemoteChange drops a removed key before the re-read lands', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(
      page({
        total: 2,
        items: [
          { key: 'cache:1', keyType: null, ttlMs: null, memoryBytes: null },
          { key: 'cache:2', keyType: null, ttlMs: null, memoryBytes: null },
        ],
      }),
    );
    await useKeyspaceStore.getState().loadRows('a', 0);

    // Hold the refresh open: the deleted row has to vanish from the window
    // before the round trip answers, not after it.
    let answer: (value: KeyPage) => void = () => {};
    vi.mocked(api.keyspaceList).mockImplementation(
      () =>
        new Promise<KeyPage>((resolve) => {
          answer = resolve;
        }),
    );
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([{ db: 0, keys: 1 }]);

    const applied = useKeyspaceStore.getState().applyRemoteChange({
      id: 'a',
      db: 0,
      key: 'cache:1',
      kind: 'removed',
      source: 'key-1',
    });

    expect(dbEntry('a', 0)?.rows.map((row) => row.key)).toEqual(['cache:2']);

    answer(
      page({
        total: 1,
        items: [{ key: 'cache:2', keyType: null, ttlMs: null, memoryBytes: null }],
      }),
    );
    await applied;

    expect(dbEntry('a', 0)?.rows.map((row) => row.key)).toEqual(['cache:2']);
    expect(useKeyspaceStore.getState().dbSizes.a).toEqual({ 0: 1 });
  });

  it('applyRemoteChange leaves a database this window never opened alone', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);

    await useKeyspaceStore.getState().applyRemoteChange({
      id: 'a',
      db: 3,
      key: 'cache:1',
      kind: 'added',
      source: 'key-1',
    });

    // Nothing was cached there, so the first read will build it from the index
    // the write already updated — no request is owed now.
    expect(api.keyspaceList).not.toHaveBeenCalled();
    expect(dbEntry('a', 3)).toBeUndefined();
  });

  it('applyView routes a plain browse to keyspace_list', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(page());

    await useKeyspaceStore.getState().applyView('a', 0);

    expect(api.keyspaceList).toHaveBeenCalled();
    expect(api.keyspaceSearch).not.toHaveBeenCalled();
  });

  it('applyView routes a search to the server-side keyspace_search cursor', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    // A flat list answers a term with rows; a tree carries it as level filters.
    useKeyspaceStore.getState().setFlatView('a', true);
    useKeyspaceStore.getState().setSearch('a', 0, 'cache');
    vi.mocked(api.keyspaceSearch).mockResolvedValue(
      searchPage([{ key: 'cache:1', keyType: null, ttlMs: null, memoryBytes: null }]),
    );

    await useKeyspaceStore.getState().applyView('a', 0);

    expect(api.keyspaceSearch).toHaveBeenCalledWith(
      'a',
      0,
      'cache',
      null,
      0,
      expect.any(Number),
      false,
      false,
    );
    expect(dbEntry('a', 0)?.rows.map((row) => row.key)).toEqual(['cache:1']);
    // An exhausted search cursor resolves the count exactly.
    expect(dbEntry('a', 0)?.total).toBe(1);
    expect(dbEntry('a', 0)?.searchExhausted).toBe(true);
  });

  it('searchKeys forwards the exact-match flag to the backend', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().setFlatView('a', true);
    useKeyspaceStore.getState().setSearch('a', 0, 'hook');
    useKeyspaceStore.getState().setFilters('a', 0, null, true, false);
    vi.mocked(api.keyspaceSearch).mockResolvedValue(searchPage([]));

    await useKeyspaceStore.getState().applyView('a', 0);

    // The 7th argument is `exact`; a whole-name search must reach the server so
    // it filters the SCAN hits instead of returning every substring match.
    expect(api.keyspaceSearch).toHaveBeenCalledWith(
      'a',
      0,
      'hook',
      null,
      0,
      expect.any(Number),
      true,
      false,
    );
  });

  it('searchKeys forwards the MATCH flag so the term reaches SCAN as a glob', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().setFlatView('a', true);
    useKeyspaceStore.getState().setSearch('a', 0, 'user:*');
    useKeyspaceStore.getState().setFilters('a', 0, null, false, true);
    vi.mocked(api.keyspaceSearch).mockResolvedValue(searchPage([]));

    await useKeyspaceStore.getState().applyView('a', 0);

    // The 8th argument is `glob`: the pattern goes to the server verbatim, so a
    // term the reader wrote as `user:*` stays a prefix match rather than being
    // wrapped and taken literally.
    expect(api.keyspaceSearch).toHaveBeenCalledWith(
      'a',
      0,
      'user:*',
      null,
      0,
      expect.any(Number),
      false,
      true,
    );
    expect(dbEntry('a', 0)?.glob).toBe(true);
  });

  it('keeps filter rows separate per database across a switch', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().setSearch('a', 0, 'cache');
    useKeyspaceStore.getState().setFilters('a', 0, 'hash', true, false);
    useKeyspaceStore.getState().setActiveDb('a', 2);

    // The database switched to browses unfiltered, whatever database 0 was filtered by.
    expect(dbEntry('a', 0)?.search).toBe('cache');
    expect(dbEntry('a', 2)?.search).toBe('');
    expect(dbEntry('a', 2)?.filterType).toBeNull();
    expect(dbEntry('a', 2)?.exact).toBe(false);

    vi.mocked(api.keyspaceList).mockResolvedValue(page());
    await useKeyspaceStore.getState().applyView('a', 2);
    expect(api.keyspaceList).toHaveBeenCalledWith(
      'a',
      2,
      expect.objectContaining({ search: null, keyType: null, exact: false }),
    );
    expect(api.keyspaceSearch).not.toHaveBeenCalled();

    // Switching back restores the terms database 0 was last browsing with.
    useKeyspaceStore.getState().setActiveDb('a', 0);
    expect(dbEntry('a', 0)?.search).toBe('cache');
    expect(dbEntry('a', 0)?.filterType).toBe('hash');
    expect(dbEntry('a', 0)?.exact).toBe(true);
  });

  it('keeps a database filter row through a manual rescan', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().setSearch('a', 0, 'cache');
    useKeyspaceStore.getState().setFilters('a', 0, 'zset', false, false);
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'scanning' }));

    await useKeyspaceStore.getState().startScan('a', 0);

    // Rescanning rebuilds the index, window and tree, not the filter row.
    expect(dbEntry('a', 0)?.search).toBe('cache');
    expect(dbEntry('a', 0)?.filterType).toBe('zset');
    expect(dbEntry('a', 0)?.rows).toEqual([]);

    // And the refresh it triggers stays a filtered search instead of falling
    // back to listing every key.
    vi.mocked(api.keyspaceSearch).mockResolvedValue(searchPage([]));
    await useKeyspaceStore.getState().applyView('a', 0);
    expect(api.keyspaceSearch).toHaveBeenCalledWith(
      'a',
      0,
      'cache',
      'zset',
      0,
      expect.any(Number),
      false,
      false,
    );
  });

  it('seeds the profile default pattern into an unfiltered database', () => {
    useKeyspaceStore.getState().ensureConn('a', 0);

    expect(useKeyspaceStore.getState().seedDefaultFilter('a', 1, 'user:*')).toBe(true);
    // A default pattern is a complete glob, so it lands in pattern mode with no
    // type and no whole-name matching.
    expect(dbEntry('a', 1)?.search).toBe('user:*');
    expect(dbEntry('a', 1)?.glob).toBe(true);
    expect(dbEntry('a', 1)?.filterType).toBeNull();
    expect(dbEntry('a', 1)?.exact).toBe(false);
  });

  it('seeds nothing for `*`, a blank pattern, or a database already filtered', () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    // `*` matches every key, which is the unfiltered tree the panel already shows.
    expect(useKeyspaceStore.getState().seedDefaultFilter('a', 0, '*')).toBe(false);
    expect(useKeyspaceStore.getState().seedDefaultFilter('a', 0, '  ')).toBe(false);
    expect(dbEntry('a', 0)?.search).toBe('');

    useKeyspaceStore.getState().setSearch('a', 0, 'hook');
    expect(useKeyspaceStore.getState().seedDefaultFilter('a', 0, 'user:*')).toBe(false);
    expect(dbEntry('a', 0)?.search).toBe('hook');
    expect(dbEntry('a', 0)?.glob).toBe(false);
  });

  it('a seeded database searches with its pattern instead of listing keys', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().setFlatView('a', true);
    useKeyspaceStore.getState().seedDefaultFilter('a', 0, 'user:*');
    vi.mocked(api.keyspaceSearch).mockResolvedValue(searchPage([]));

    await useKeyspaceStore.getState().applyView('a', 0);

    expect(api.keyspaceSearch).toHaveBeenCalledWith(
      'a',
      0,
      'user:*',
      null,
      0,
      expect.any(Number),
      false,
      true,
    );
    expect(api.keyspaceList).not.toHaveBeenCalled();
  });

  it('answers a term on the tree with filtered levels and their real count', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceTree).mockResolvedValue(
      treePage([node('api_cache', 'api_cache', 19)], false, 19),
    );

    useKeyspaceStore.getState().setSearch('a', 0, 'api_cache');
    await useKeyspaceStore.getState().applyView('a', 0);

    // The level carries the term, so its folder counts every key the term keeps
    // across the whole index — not the rows the client happens to hold.
    expect(api.keyspaceTree).toHaveBeenCalledWith('a', 0, '', ':', 0, LEVEL_PAGE, {
      search: 'api_cache',
      exact: false,
      glob: false,
    });
    // The header reads that same figure.
    expect(dbEntry('a', 0)?.total).toBe(19);
    expect(api.keyspaceSearch).not.toHaveBeenCalled();
  });

  it('drops the tree cached under the previous term when a new one is committed', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceTree)
      .mockResolvedValueOnce(treePage([node('api_cache', 'api_cache', 19)], false, 19))
      .mockResolvedValueOnce(
        treePage(
          [node('function', 'api_cache:function', 12), node('shop', 'api_cache:shop', 7)],
          false,
          19,
        ),
      );
    await useKeyspaceStore.getState().loadTree('a', 0, '', ':');
    await useKeyspaceStore
      .getState()
      .toggleNode('a', 0, dbEntry('a', 0)!.treeByPrefix['']!.nodes[0], ':');

    useKeyspaceStore.getState().setSearch('a', 0, 'api_cache');
    // Levels cached under the previous term no longer describe what is shown,
    // and neither does the shape they were opened into.
    expect(dbEntry('a', 0)?.treeByPrefix).toEqual({});
    expect(dbEntry('a', 0)?.expanded).toEqual([]);

    vi.mocked(api.keyspaceTree).mockResolvedValue(
      treePage([node('api_cache', 'api_cache', 19)], false, 19),
    );
    await useKeyspaceStore.getState().applyView('a', 0);

    const filter = { search: 'api_cache', exact: false, glob: false };
    expect(api.keyspaceTree).toHaveBeenNthCalledWith(3, 'a', 0, '', ':', 0, LEVEL_PAGE, filter);
    expect(dbEntry('a', 0)?.treeByPrefix['']?.nodes[0].keyCount).toBe(19);
    expect(dbEntry('a', 0)?.total).toBe(19);
  });

  it('a filtered folder preview asks only for the keys the term keeps', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().setSearch('a', 0, 'list');
    vi.mocked(api.keyspaceKeysUnder).mockResolvedValue(keysUnder(['api_cache:list:1']));

    const result = await useKeyspaceStore
      .getState()
      .previewSubtree('a', 0, 'api_cache', ':', 'api_cache');

    expect(api.keyspaceKeysUnder).toHaveBeenCalledWith('a', 0, 'api_cache:', undefined, {
      search: 'list',
      exact: false,
      glob: false,
    });
    // The folder's own key is not part of a filtered view, so it is not swept in.
    expect(result?.keys).toEqual(['api_cache:list:1']);
  });

  it('treats a missing filter term as no filter at all', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    // An entry that never went through `emptyDb` has no filter fields. An absent
    // type must not compare against `null` as "a type filter is active".
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          treeByPrefix: { '': { nodes: [], hasMore: false, loaded: 0 } },
        } as unknown as DbEntry,
      },
    }));
    vi.mocked(api.keyspaceList).mockResolvedValue(page());

    await useKeyspaceStore.getState().applyView('a', 0);

    expect(api.keyspaceSearch).not.toHaveBeenCalled();
    expect(api.keyspaceList).toHaveBeenCalledWith(
      'a',
      0,
      expect.objectContaining({ search: null, keyType: null, exact: false }),
    );
  });

  it('searchKeys keeps paging until the match target or exhaustion', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().setSearch('a', 0, 'key');
    const half = Array.from({ length: 100 }, (_, i) => ({
      key: `key:${i}`,
      keyType: null,
      ttlMs: null,
      memoryBytes: null,
    }));
    vi.mocked(api.keyspaceSearch)
      .mockResolvedValueOnce(searchPage(half, 7, false))
      .mockResolvedValueOnce(searchPage(half, 0, true));

    await useKeyspaceStore.getState().searchKeys('a', 0);

    expect(api.keyspaceSearch).toHaveBeenCalledTimes(2);
    // The second call continues from the first page's returned cursor.
    expect(api.keyspaceSearch).toHaveBeenLastCalledWith(
      'a',
      0,
      'key',
      null,
      7,
      expect.any(Number),
      false,
      false,
    );
    expect(dbEntry('a', 0)?.rows).toHaveLength(200);
    expect(dbEntry('a', 0)?.searchCursor).toBe(0);
  });

  it('cancelScan delegates to the backend with the database', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceCancel).mockResolvedValue(true);
    await useKeyspaceStore.getState().cancelScan('a', 0);
    expect(api.keyspaceCancel).toHaveBeenCalledWith('a', 0);
  });

  it('loadTree caches a level by its queried prefix', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceTree).mockResolvedValue(treePage([node('user', 'user', 3)]));

    await useKeyspaceStore.getState().loadTree('a', 0, '', ':');

    expect(api.keyspaceTree).toHaveBeenCalledWith('a', 0, '', ':', 0, LEVEL_PAGE, undefined);
    expect(dbEntry('a', 0)?.treeByPrefix['']?.nodes).toHaveLength(1);
    expect(dbEntry('a', 0)?.treeLoading).toBe(false);
  });

  it('loadMoreNode appends the next page and advances the offset', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceTree).mockResolvedValue(treePage([node('user', 'user', 3)], true));
    await useKeyspaceStore.getState().loadTree('a', 0, '', ':');
    expect(dbEntry('a', 0)?.treeByPrefix['']?.hasMore).toBe(true);

    vi.mocked(api.keyspaceTree).mockResolvedValueOnce(treePage([node('app', 'app', 2)], false));
    await useKeyspaceStore.getState().loadMoreNode('a', 0, '', ':');

    // Second page requested at the cached level's `loaded` offset.
    expect(api.keyspaceTree).toHaveBeenLastCalledWith('a', 0, '', ':', 1, LEVEL_PAGE, undefined);
    expect(dbEntry('a', 0)?.treeByPrefix['']?.nodes.map((n) => n.segment)).toEqual(['user', 'app']);
    expect(dbEntry('a', 0)?.treeByPrefix['']?.loaded).toBe(2);
    expect(dbEntry('a', 0)?.treeByPrefix['']?.hasMore).toBe(false);
  });

  it('stops one tree level at its guard and asks before the next page', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          ...dbEntry('a', 0)!,
          treeByPrefix: {
            '': { nodes: [], hasMore: true, loaded: GUARD_CHILDREN },
          },
        },
      },
    }));

    await useKeyspaceStore.getState().loadMoreNode('a', 0, '', ':');

    expect(api.keyspaceTree).not.toHaveBeenCalled();
    expect(dbEntry('a', 0)?.treeByPrefix['']?.held).toBe(true);
  });

  it('pages a held level in once the reader lets it grow', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          ...dbEntry('a', 0)!,
          treeByPrefix: {
            '': { nodes: [], hasMore: true, loaded: GUARD_CHILDREN, held: true },
          },
        },
      },
    }));
    vi.mocked(api.keyspaceTree).mockResolvedValue(treePage([node('k', 'k', 1, true)]));

    await useKeyspaceStore.getState().resumeNode('a', 0, '', ':');

    expect(dbEntry('a', 0)?.treeByPrefix['']?.held).toBe(false);
    expect(api.keyspaceTree).toHaveBeenCalledWith(
      'a',
      0,
      '',
      ':',
      GUARD_CHILDREN,
      LEVEL_PAGE,
      undefined,
    );
    expect(dbEntry('a', 0)?.treeByPrefix['']?.nodes).toHaveLength(1);
  });

  it('toggleNode lazily loads children then expands', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceTree).mockResolvedValueOnce(treePage([node('user', 'user', 3)]));
    vi.mocked(api.keyspaceTree).mockResolvedValueOnce(treePage([node('42', 'user:42', 2)]));
    vi.mocked(api.keyspaceTree).mockResolvedValueOnce(treePage([]));

    await useKeyspaceStore.getState().loadTree('a', 0, '', ':');
    const root = dbEntry('a', 0)!.treeByPrefix['']!.nodes[0];
    await useKeyspaceStore.getState().toggleNode('a', 0, root, ':');

    expect(api.keyspaceTree).toHaveBeenNthCalledWith(2, 'a', 0, 'user:', ':', 0, LEVEL_PAGE, undefined);
    // `user:42` is the only child of `user:` and a folder of its own, so the one
    // click carried on into it instead of stopping a level short.
    expect(api.keyspaceTree).toHaveBeenNthCalledWith(3, 'a', 0, 'user:42:', ':', 0, LEVEL_PAGE, undefined);
    expect(dbEntry('a', 0)?.expanded).toEqual(['user', 'user:42']);
    expect(dbEntry('a', 0)?.treeByPrefix['user:']?.nodes).toHaveLength(1);

    // Collapsing must not refetch the cached level.
    await useKeyspaceStore.getState().toggleNode('a', 0, root, ':');
    expect(api.keyspaceTree).toHaveBeenCalledTimes(3);
    expect(dbEntry('a', 0)?.expanded).toEqual(['user:42']);
  });

  it('toggleNode stops the chain where the only level forks', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceTree).mockResolvedValueOnce(treePage([node('user', 'user', 4)]));
    vi.mocked(api.keyspaceTree).mockResolvedValueOnce(
      treePage([node('1', 'user:1', 2), node('2', 'user:2', 2)]),
    );

    await useKeyspaceStore.getState().loadTree('a', 0, '', ':');
    const root = dbEntry('a', 0)!.treeByPrefix['']!.nodes[0];
    await useKeyspaceStore.getState().toggleNode('a', 0, root, ':');

    // Two children mean two choices for the reader: nothing opened behind their back.
    expect(api.keyspaceTree).toHaveBeenCalledTimes(2);
    expect(dbEntry('a', 0)?.expanded).toEqual(['user']);
  });

  it('refreshNode re-reads the levels around a node and the database counts', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceTree)
      .mockResolvedValueOnce(treePage([node('user', 'user', 5)]))
      .mockResolvedValueOnce(treePage([node('42', 'user:42', 3)]))
      .mockResolvedValueOnce(treePage([node('name', 'user:42:name', 1, true)]))
      // The refresh answers: the level listing user:, then its open children.
      .mockResolvedValueOnce(treePage([node('42', 'user:42', 4)]))
      .mockResolvedValueOnce(treePage([]));
    vi.mocked(api.keyspaceList).mockResolvedValue(page());
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([{ db: 0, keys: 6 }]);

    await useKeyspaceStore.getState().loadTree('a', 0, '', ':');
    const user = dbEntry('a', 0)!.treeByPrefix['']!.nodes[0];
    await useKeyspaceStore.getState().toggleNode('a', 0, user, ':');
    const node42 = dbEntry('a', 0)!.treeByPrefix['user:']!.nodes[0];
    await useKeyspaceStore.getState().toggleNode('a', 0, node42, ':');

    await useKeyspaceStore.getState().refreshNode('a', 0, 'user:42', ':');

    expect(api.keyspaceTree).toHaveBeenNthCalledWith(4, 'a', 0, 'user:', ':', 0, LEVEL_PAGE, undefined);
    expect(api.keyspaceTree).toHaveBeenNthCalledWith(5, 'a', 0, 'user:42:', ':', 0, LEVEL_PAGE, undefined);
    expect(dbEntry('a', 0)?.treeByPrefix['user:']?.nodes[0].keyCount).toBe(4);
    expect(api.keyspaceList).toHaveBeenCalled();
    expect(useKeyspaceStore.getState().dbSizes.a).toEqual({ 0: 6 });
  });

  it('previewSubtree lists a folder subtree and reports truncation', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceKeysUnder).mockResolvedValue(keysUnder(['user:42:name'], true));

    const result = await useKeyspaceStore.getState().previewSubtree('a', 0, 'user', ':', 'user');

    expect(api.keyspaceKeysUnder).toHaveBeenCalledWith('a', 0, 'user:', undefined, undefined);
    // The folder's own key is folded in when it is not already present.
    expect(result?.keys).toEqual(['user:42:name', 'user']);
    expect(result?.truncated).toBe(true);
  });

  it('deleteRows deletes an explicit previewed key list', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceTree).mockResolvedValue(treePage([]));
    vi.mocked(api.keyspaceList).mockResolvedValue(page());
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([{ db: 0, keys: 1 }]);
    vi.mocked(api.keyDeleteMany).mockResolvedValue(2);

    const removed = await useKeyspaceStore
      .getState()
      .deleteRows('a', 0, ['user:42:name', 'user']);

    expect(api.keyspaceKeysUnder).not.toHaveBeenCalled();
    expect(api.keyDeleteMany).toHaveBeenCalledWith('a', 0, ['user:42:name', 'user']);
    expect(removed).toEqual(['user:42:name', 'user']);
  });

  it('deleteRows reports a failure instead of throwing', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyDeleteMany).mockRejectedValue(new Error('boom'));

    await expect(
      useKeyspaceStore.getState().deleteRows('a', 0, ['user']),
    ).resolves.toBeNull();
    expect(conn('a')?.error).toContain('boom');
  });

  it('deleteRows re-reads every open tree level and the key counts', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    // Simulate a database browsed as a tree: one root level already cached.
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          ...state.dbs['a:0'],
          treeByPrefix: { '': { nodes: [], hasMore: false, loaded: 0 } },
        } as DbEntry,
      },
    }));
    vi.mocked(api.keyspaceList).mockResolvedValue(page({ items: [], total: 0 }));
    vi.mocked(api.keyspaceTree).mockResolvedValue(treePage([]));
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([{ db: 0, keys: 0 }]);
    vi.mocked(api.keyDeleteMany).mockResolvedValue(1);

    await useKeyspaceStore.getState().deleteRows('a', 0, ['user:42:name']);

    // The deleted key must leave the open folders too, not only the page window.
    expect(api.keyspaceTree).toHaveBeenCalledWith('a', 0, '', ':', 0, LEVEL_PAGE, undefined);
    expect(api.keyspaceDbSizes).toHaveBeenCalledWith('a');
  });

  it('deleteRows removes an explicit key list and refetches the window', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(page({ items: [], total: 0 }));
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([{ db: 0, keys: 0 }]);
    vi.mocked(api.keyDeleteMany).mockResolvedValue(1);

    const removed = await useKeyspaceStore.getState().deleteRows('a', 0, ['user:42:name']);

    expect(api.keyDeleteMany).toHaveBeenCalledWith('a', 0, ['user:42:name']);
    expect(removed).toEqual(['user:42:name']);
    expect(dbEntry('a', 0)?.rows).toEqual([]);

    // An empty list must not issue a DEL, but still refreshes what is shown.
    vi.mocked(api.keyDeleteMany).mockClear();
    await useKeyspaceStore.getState().deleteRows('a', 0, []);
    expect(api.keyDeleteMany).not.toHaveBeenCalled();
  });

  it('deleteRows stops between chunks and keeps what it already took', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(page({ items: [], total: 0 }));
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([{ db: 0, keys: 0 }]);
    vi.mocked(api.keyDeleteMany).mockResolvedValue(5_000);
    const keys = Array.from({ length: 12_000 }, (_, index) => `k${index}`);
    let stop = false;
    const task = {
      stopped: () => stop,
      // The operator's stop lands while the first chunk is being reported.
      step: async () => {
        stop = true;
      },
    };

    const removed = await useKeyspaceStore.getState().deleteRows('a', 0, keys, task);

    expect(api.keyDeleteMany).toHaveBeenCalledTimes(1);
    expect(api.keyDeleteMany).toHaveBeenCalledWith('a', 0, keys.slice(0, 5_000));
    // A stopped delete never claims the keys it did not send.
    expect(removed).toEqual(keys.slice(0, 5_000));
  });

  it('a quiet delete widens its slices because nothing follows them', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    vi.mocked(api.keyspaceList).mockResolvedValue(page({ items: [], total: 0 }));
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([{ db: 0, keys: 0 }]);
    vi.mocked(api.keyDeleteMany).mockResolvedValue(12_000);
    const keys = Array.from({ length: 12_000 }, (_, index) => `k${index}`);

    const removed = await useKeyspaceStore.getState().deleteRows('a', 0, keys, undefined, true);

    // The same list costs two slices while watched, one when it is not.
    expect(api.keyDeleteMany).toHaveBeenCalledTimes(1);
    expect(api.keyDeleteMany).toHaveBeenCalledWith('a', 0, keys);
    expect(removed).toEqual(keys);
  });

  it('startScan invalidates cached tree levels and a matching selection', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().selectKey('a', 0, 'stale');
    useKeyspaceStore.setState((state) => ({
      dbs: {
        ...state.dbs,
        'a:0': {
          ...dbEntry('a', 0)!,
          treeByPrefix: { '': { nodes: [node('stale', 'stale', 1, true)], hasMore: false, loaded: 1 } },
          expanded: ['x'],
        },
      },
    }));
    vi.mocked(api.keyspaceScan).mockResolvedValue(progress({ status: 'scanning' }));

    await useKeyspaceStore.getState().startScan('a', 0);

    expect(dbEntry('a', 0)?.treeByPrefix).toEqual({});
    expect(dbEntry('a', 0)?.expanded).toEqual([]);
    expect(conn('a')?.selectedKey).toBeNull();
  });

  it('selectKey records the owning database and promotes it to active', () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.getState().toggleDb('a', 5);
    useKeyspaceStore.getState().selectKey('a', 5, 'user:42:name');
    expect(conn('a')?.selectedKey).toEqual({ db: 5, key: 'user:42:name' });
    expect(conn('a')?.activeDb).toBe(5);
  });

  it('resetConn and forgetConn drop the connection and every database entry', () => {
    useKeyspaceStore.getState().ensureConn('a', 1);
    useKeyspaceStore.getState().setActiveDb('a', 2);
    useKeyspaceStore.getState().resetConn('a');
    expect(conn('a')).toBeUndefined();
    expect(dbEntry('a', 1)).toBeUndefined();
    expect(dbEntry('a', 2)).toBeUndefined();

    useKeyspaceStore.getState().ensureConn('b', 2);
    useKeyspaceStore.getState().forgetConn('b');
    expect(conn('b')).toBeUndefined();
    expect(dbEntry('b', 2)).toBeUndefined();
  });
});
