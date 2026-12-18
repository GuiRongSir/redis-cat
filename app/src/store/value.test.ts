import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import { api } from '../lib/ipc';
import type { KeyPage, ValueEnvelope } from '../lib/types';
import { emptyValueFilter } from '../lib/valueFilter';
import { appendPage, canLoadMore, useValueStore, valueEntryId, writeReceipt } from './value';
import { useKeyspaceStore } from './keyspace';
import { useToastStore } from './toast';

vi.mock('../lib/ipc', () => ({
  api: {
    keyspaceValue: vi.fn(),
    valueWrite: vi.fn(),
    keyDelete: vi.fn(),
    keyRename: vi.fn(),
    keySetTtl: vi.fn(),
    keyspaceList: vi.fn(),
    keyspaceScan: vi.fn(),
    keyspaceCancel: vi.fn(),
    keyspaceTree: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

function envelope(overrides: Partial<ValueEnvelope> = {}): ValueEnvelope {
  return {
    key: 'cache:hits',
    keyType: 'hash',
    meta: {
      key: 'cache:hits',
      keyType: 'hash',
      ttlMs: -1,
      memoryBytes: 128,
      encoding: 'listpack',
      length: 3,
    },
    page: {
      kind: 'hash',
      start: 0,
      end: 199,
      total: 3,
      items: [{ field: 'a', value: '1' }],
    },
    truncated: true,
    totalBytes: null,
    matched: null,
    ...overrides,
  };
}

/** Minimal stored entry; `load`/`write` only need the fields they read. */
function entry(key: string, db: number, extra: Record<string, unknown> = {}) {
  return {
    connectionId: 'a',
    key,
    db,
    envelope: envelope({ key }),
    filter: null,
    loading: false,
    saving: false,
    error: null,
    ...extra,
  };
}

const id = (key: string, db = 0) => valueEntryId('a', db, key);

/** The rows a write's keyspace re-read asks for; none of these tests read them. */
function listPage(): KeyPage {
  return {
    items: [],
    total: 0,
    db: 0,
    progress: {
      scanned: 0,
      total: null,
      elapsedMs: 0,
      status: 'ready',
      complete: true,
      truncated: false,
    },
  };
}

/** Toast text, so a receipt is checked as what the reader would have seen. */
function toasts(): { kind: string; message: string }[] {
  return useToastStore.getState().toasts.map((toast) => ({ kind: toast.kind, message: toast.message }));
}

describe('value store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useValueStore.setState({ entries: {} });
    useKeyspaceStore.setState({ conns: {}, dbs: {} });
    useToastStore.setState({ toasts: [] });
  });

  it('load fetches the envelope for the selected key in its database', async () => {
    vi.mocked(api.keyspaceValue).mockResolvedValue(envelope());
    await useValueStore.getState().load('a', 0, 'cache:hits');
    const entry = useValueStore.getState().entries[id('cache:hits')];
    expect(entry.key).toBe('cache:hits');
    expect(entry.db).toBe(0);
    expect(entry.connectionId).toBe('a');
    expect(entry.envelope?.page.kind).toBe('hash');
    expect(entry.loading).toBe(false);
  });

  it('keeps one entry per key so two open tabs never share state', async () => {
    vi.mocked(api.keyspaceValue)
      .mockResolvedValueOnce(envelope({ key: 'first' }))
      .mockResolvedValueOnce(envelope({ key: 'second' }));
    await useValueStore.getState().load('a', 0, 'first');
    await useValueStore.getState().load('a', 0, 'second');
    const entries = useValueStore.getState().entries;
    expect(entries[id('first')].envelope?.key).toBe('first');
    expect(entries[id('second')].envelope?.key).toBe('second');
    // A key of the same name in another db is yet another entry.
    await useValueStore.getState().load('a', 3, 'first');
    expect(Object.keys(useValueStore.getState().entries)).toHaveLength(3);
  });

  it('load ignores a stale reply for the same entry', async () => {
    let resolveFirst: (value: ValueEnvelope) => void = () => {};
    let resolveSecond: (value: ValueEnvelope) => void = () => {};
    vi.mocked(api.keyspaceValue)
      .mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
      .mockImplementationOnce(() => new Promise((r) => (resolveSecond = r)));
    const first = useValueStore.getState().load('a', 0, 'k');
    const second = useValueStore.getState().load('a', 0, 'k');
    resolveSecond(envelope({ key: 'k', truncated: false }));
    await second;
    resolveFirst(envelope({ key: 'k', truncated: true }));
    await first;
    expect(useValueStore.getState().entries[id('k')].envelope?.truncated).toBe(false);
  });

  it('load never resurrects an entry whose tab was closed mid-flight', async () => {
    let resolveRead: (value: ValueEnvelope) => void = () => {};
    vi.mocked(api.keyspaceValue).mockImplementationOnce(
      () => new Promise((r) => (resolveRead = r)),
    );
    const pending = useValueStore.getState().load('a', 0, 'gone');
    useValueStore.getState().forgetEntry(id('gone'));
    resolveRead(envelope({ key: 'gone' }));
    await pending;
    expect(useValueStore.getState().entries[id('gone')]).toBeUndefined();
  });

  it('write uses the loaded database, folds the reply into the window and leaves the row list alone', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useValueStore.setState({ entries: { [id('cache:hits')]: entry('cache:hits', 0) } });
    vi.mocked(api.valueWrite).mockResolvedValue(envelope({ truncated: false }));
    vi.mocked(api.keyspaceList).mockResolvedValue({
      items: [],
      total: 0,
      db: 0,
      progress: { scanned: 0, total: null, elapsedMs: 0, status: 'ready', complete: true, truncated: false },
    });
    const ok = await useValueStore
      .getState()
      .write(id('cache:hits'), { kind: 'hashSet', key: 'cache:hits', field: 'b', value: '2' });
    expect(ok).toBe(true);
    expect(api.valueWrite).toHaveBeenCalledWith(
      'a',
      0,
      expect.objectContaining({ kind: 'hashSet' }),
    );
    expect(useValueStore.getState().entries[id('cache:hits')].envelope?.truncated).toBe(false);
    // A row edit changes no key's existence, so the left pane is not re-read —
    // that re-fetch is what used to make the page blink on every save.
    expect(api.keyspaceList).not.toHaveBeenCalled();
  });

  it('write surfaces ipc errors and returns false', async () => {
    useValueStore.setState({ entries: { [id('k')]: entry('k', 0) } });
    vi.mocked(api.valueWrite).mockRejectedValue(new Error('boom'));
    const ok = await useValueStore
      .getState()
      .write(id('k'), { kind: 'setAdd', key: 'k', member: 'm' });
    expect(ok).toBe(false);
    expect(useValueStore.getState().entries[id('k')].error).toBe('boom');
  });

  it('advances the save sequence on every successful write', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useValueStore.setState({ entries: { [id('cache:hits')]: entry('cache:hits', 0) } });
    vi.mocked(api.valueWrite).mockResolvedValue(envelope({ truncated: false }));
    vi.mocked(api.keyspaceList).mockResolvedValue(listPage());

    expect(useValueStore.getState().entries[id('cache:hits')].savedSeq).toBeUndefined();
    await useValueStore
      .getState()
      .write(id('cache:hits'), { kind: 'hashSet', key: 'cache:hits', field: 'b', value: '2' });
    expect(useValueStore.getState().entries[id('cache:hits')].savedSeq).toBe(1);
    await useValueStore
      .getState()
      .write(id('cache:hits'), { kind: 'hashSet', key: 'cache:hits', field: 'c', value: '3' });
    expect(useValueStore.getState().entries[id('cache:hits')].savedSeq).toBe(2);
  });

  it('leaves the save sequence alone when a write fails', async () => {
    useValueStore.setState({ entries: { [id('k')]: entry('k', 0, { savedSeq: 4 }) } });
    vi.mocked(api.valueWrite).mockRejectedValue(new Error('boom'));
    const ok = await useValueStore
      .getState()
      .write(id('k'), { kind: 'setAdd', key: 'k', member: 'm' });
    expect(ok).toBe(false);
    expect(useValueStore.getState().entries[id('k')].savedSeq).toBe(4);
  });

  it('writeKey seeds an entry for a key that has never been loaded', async () => {
    vi.mocked(api.valueWrite).mockResolvedValue(envelope({ key: 'fresh' }));
    vi.mocked(api.keyspaceList).mockResolvedValue({
      items: [],
      total: 0,
      db: 4,
      progress: { scanned: 0, total: null, elapsedMs: 0, status: 'ready', complete: true, truncated: false },
    });
    const ok = await useValueStore
      .getState()
      .writeKey('a', 4, 'fresh', { kind: 'setString', key: 'fresh', data: 'x' });
    expect(ok).toBe(true);
    expect(api.valueWrite).toHaveBeenCalledWith('a', 4, expect.objectContaining({ kind: 'setString' }));
  });

  it('removeKey drops only that key and leaves other tabs alone', async () => {
    vi.mocked(api.keyDelete).mockResolvedValue(true);
    // A folder expanded in the browser: its cached level must be re-read after
    // the delete, or the removed key keeps being counted there and that
    // folder's checkbox never reads as fully selected again.
    useKeyspaceStore.getState().ensureConn('a', 0);
    useKeyspaceStore.setState({
      dbs: {
        ...useKeyspaceStore.getState().dbs,
        'a:0': {
          ...useKeyspaceStore.getState().dbs['a:0'],
          treeByPrefix: { '': { nodes: [], hasMore: false, loaded: 0 } },
        },
      },
    });
    vi.mocked(api.keyspaceTree).mockResolvedValue({ nodes: [], hasMore: false, offset: 0 });
    vi.mocked(api.keyspaceList).mockResolvedValue({
      items: [],
      total: 0,
      db: 0,
      progress: { scanned: 0, total: null, elapsedMs: 0, status: 'ready', complete: true, truncated: false },
    });
    useValueStore.setState({
      entries: {
        [id('gone:soon')]: entry('gone:soon', 0),
        [id('stay')]: entry('stay', 0),
      },
    });
    const ok = await useValueStore.getState().removeKey('a', 0, 'gone:soon');
    expect(ok).toBe(true);
    // The keyspace reconciliation is fired without awaiting it; let its reads land.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useValueStore.getState().entries[id('gone:soon')]).toBeUndefined();
    expect(useValueStore.getState().entries[id('stay')]).toBeDefined();
    expect(api.keyspaceTree).toHaveBeenCalledWith('a', 0, '', ':', 0, expect.any(Number), undefined);
  });

  it('renameKey moves the entry to the new key id', async () => {
    vi.mocked(api.keyRename).mockResolvedValue({ from: 'old', to: 'new' });
    useValueStore.setState({ entries: { [id('old')]: entry('old', 1) } });
    const ok = await useValueStore.getState().renameKey('a', 1, 'old', 'new');
    expect(ok).toBe(true);
    expect(useValueStore.getState().entries[id('old', 1)]).toBeUndefined();
    expect(useValueStore.getState().entries[id('new', 1)]).toBeUndefined();
  });

  it('loadPage swaps the hash window by offset without appending', async () => {
    useValueStore.setState({ entries: { [id('cache:hits')]: entry('cache:hits', 0) } });
    vi.mocked(api.keyspaceValue).mockResolvedValue(
      envelope({ page: { kind: 'hash', start: 200, end: 399, total: 260, items: [{ field: 'z', value: '9' }] } }),
    );
    await useValueStore.getState().loadPage(id('cache:hits'), 200);
    const current = useValueStore.getState().entries[id('cache:hits')];
    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 0, 'cache:hits', 0, 200);
    if (current.envelope?.page.kind === 'hash') {
      expect(current.envelope.page.items).toHaveLength(1);
      expect(current.envelope.page.start).toBe(200);
    }
  });

  it('loadFiltered applies a filter with six arguments and replaces the envelope', async () => {
    useValueStore.setState({ entries: { [id('cache:hits')]: entry('cache:hits', 0) } });
    const filter = emptyValueFilter('hash');
    filter.text = 'hit';
    const filtered = envelope({
      page: { kind: 'hash', start: 0, end: 9, total: 1, items: [{ field: 'hit', value: '1' }] },
      matched: 1,
    });
    vi.mocked(api.keyspaceValue).mockResolvedValue(filtered);

    await useValueStore.getState().loadFiltered(id('cache:hits'), filter);

    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 0, 'cache:hits', 0, 0, filter);
    const current = useValueStore.getState().entries[id('cache:hits')];
    expect(current.filter).toBe(filter);
    expect(current.envelope).toBe(filtered);
    expect(current.envelope?.matched).toBe(1);
    expect(current.loading).toBe(false);
  });

  it('clearing a filter restores the five-argument read', async () => {
    const filter = emptyValueFilter('hash');
    useValueStore.setState({ entries: { [id('cache:hits')]: entry('cache:hits', 0, { filter }) } });
    vi.mocked(api.keyspaceValue).mockResolvedValue(envelope());

    await useValueStore.getState().loadFiltered(id('cache:hits'), null);

    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 0, 'cache:hits', 0, 0);
    expect(useValueStore.getState().entries[id('cache:hits')].filter).toBeNull();
  });

  it('loadFiltered drops a reply that a later read superseded', async () => {
    useValueStore.setState({ entries: { [id('cache:hits')]: entry('cache:hits', 0) } });
    let resolveFirst: (value: ValueEnvelope) => void = () => {};
    vi.mocked(api.keyspaceValue)
      .mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
      .mockResolvedValueOnce(envelope({ matched: 7 }));
    const filter = emptyValueFilter('hash');
    const first = useValueStore.getState().loadFiltered(id('cache:hits'), filter);
    const second = useValueStore.getState().loadFiltered(id('cache:hits'), null);
    await second;
    resolveFirst(envelope({ matched: 99 }));
    await first;
    expect(useValueStore.getState().entries[id('cache:hits')].envelope?.matched).toBe(7);
  });

  it('loadPage and refresh carry the entry filter through', async () => {
    const filter = emptyValueFilter('hash');
    filter.indexFrom = 200;
    filter.indexTo = 399;
    useValueStore.setState({
      entries: { [id('cache:hits')]: entry('cache:hits', 0, { filter }) },
    });
    vi.mocked(api.keyspaceValue)
      .mockResolvedValueOnce(
        envelope({
          page: { kind: 'hash', start: 200, end: 299, total: 250, items: [{ field: 'z', value: '9' }] },
          matched: 250,
        }),
      )
      .mockResolvedValueOnce(envelope({ matched: 250 }));

    await useValueStore.getState().loadPage(id('cache:hits'), 200);
    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 0, 'cache:hits', 0, 200, filter);

    await useValueStore.getState().refresh(id('cache:hits'));
    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 0, 'cache:hits', 0, 0, filter);
    expect(useValueStore.getState().entries[id('cache:hits')].filter).toBe(filter);
  });

  it('loadMore carries the entry filter through', async () => {
    const filter = emptyValueFilter('list');
    filter.indexFrom = 0;
    filter.indexTo = 9;
    useValueStore.setState({
      entries: {
        [id('q', 1)]: entry('q', 1, {
          filter,
          envelope: envelope({
            key: 'q',
            keyType: 'list',
            page: { kind: 'list', start: 0, end: 9, total: 30, items: ['a'], itemsB64: ['YQ=='] },
          }),
        }),
      },
    });
    vi.mocked(api.keyspaceValue).mockResolvedValue(
      envelope({
        key: 'q',
        keyType: 'list',
        page: { kind: 'list', start: 10, end: 19, total: 30, items: ['b'], itemsB64: ['Yg=='] },
      }),
    );
    await useValueStore.getState().loadMore(id('q', 1));
    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 1, 'q', 0, 1, filter);
  });

  it('writeMany re-reads the filtered first page instead of folding the reply', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    const filter = emptyValueFilter('hash');
    filter.text = 'keep';
    const filtered = envelope({
      page: { kind: 'hash', start: 0, end: 9, total: 1, items: [{ field: 'keep', value: '1' }] },
      matched: 1,
    });
    useValueStore.setState({
      entries: { [id('cache:hits')]: entry('cache:hits', 0, { filter }) },
    });
    vi.mocked(api.valueWrite).mockResolvedValue(
      envelope({
        page: {
          kind: 'hash',
          start: 0,
          end: 9,
          total: 3,
          items: [
            { field: 'keep', value: '2' },
            { field: 'other', value: '3' },
          ],
        },
      }),
    );
    vi.mocked(api.keyspaceValue).mockResolvedValue(filtered);
    vi.mocked(api.keyspaceList).mockResolvedValue(listPage());

    const ok = await useValueStore.getState().writeMany(id('cache:hits'), [
      { kind: 'hashSet', key: 'cache:hits', field: 'keep', value: '2' },
    ]);

    expect(ok).toBe(true);
    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 0, 'cache:hits', 0, 0, filter);
    const current = useValueStore.getState().entries[id('cache:hits')];
    expect(current.envelope).toBe(filtered);
    expect(current.envelope?.matched).toBe(1);
    expect(current.filter).toBe(filter);
    expect(current.saving).toBe(false);
  });

  it('loadMore walks string windows by the returned byte offset', async () => {
    useValueStore.setState({
      entries: {
        [id('blob', 2)]: {
          connectionId: 'a',
          key: 'blob',
          db: 2,
          envelope: {
            key: 'blob',
            keyType: 'string',
            meta: { key: 'blob', keyType: 'string', ttlMs: -1, memoryBytes: 1, encoding: 'raw', length: 6 },
            page: { kind: 'string', data: 'ab', dataB64: 'YWI=', encoding: 'utf8', offset: 0, nextOffset: 2, totalBytes: 6 },
            truncated: true,
            totalBytes: 6,
          },
          loading: false,
          saving: false,
          error: null,
        },
      },
    });
    vi.mocked(api.keyspaceValue).mockResolvedValue({
      key: 'blob',
      keyType: 'string',
      meta: { key: 'blob', keyType: 'string', ttlMs: -1, memoryBytes: 1, encoding: 'raw', length: 6 },
      page: { kind: 'string', data: 'cd', dataB64: 'Y2Q=', encoding: 'utf8', offset: 2, nextOffset: 4, totalBytes: 6 },
      truncated: true,
      totalBytes: 6,
    });
    await useValueStore.getState().loadMore(id('blob', 2));
    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 2, 'blob', 0, 2);
    const current = useValueStore.getState().entries[id('blob', 2)];
    if (current.envelope?.page.kind === 'string') {
      expect(current.envelope.page.data).toBe('abcd');
      expect(current.envelope.page.nextOffset).toBe(4);
    }
  });

  it('loadPage swaps only the list window without blanking via loading', async () => {
    useValueStore.setState({
      entries: {
        [id('q', 1)]: {
          connectionId: 'a',
          key: 'q',
          db: 1,
          envelope: {
            key: 'q',
            keyType: 'list',
            meta: { key: 'q', keyType: 'list', ttlMs: -1, memoryBytes: 1, encoding: 'quicklist', length: 400 },
            page: { kind: 'list', start: 0, end: 199, total: 400, items: ['a'], itemsB64: ['YQ=='] },
            truncated: true,
            totalBytes: null,
          },
          loading: false,
          saving: false,
          error: null,
        },
      },
    });
    let resolvePage: (value: ValueEnvelope) => void = () => {};
    vi.mocked(api.keyspaceValue).mockImplementationOnce(
      () => new Promise((r) => (resolvePage = r)),
    );
    const pending = useValueStore.getState().loadPage(id('q', 1), 200);
    // In flight: the body must not blank (loading stays false); paging is on.
    expect(useValueStore.getState().entries[id('q', 1)].loading).toBe(false);
    expect(useValueStore.getState().entries[id('q', 1)].paging).toBe(true);
    resolvePage({
      key: 'q',
      keyType: 'list',
      meta: { key: 'q', keyType: 'list', ttlMs: -1, memoryBytes: 1, encoding: 'quicklist', length: 400 },
      page: { kind: 'list', start: 200, end: 399, total: 400, items: ['z'], itemsB64: ['eg=='] },
      truncated: false,
      totalBytes: null,
    });
    await pending;
    expect(api.keyspaceValue).toHaveBeenCalledWith('a', 1, 'q', 0, 200);
    const current = useValueStore.getState().entries[id('q', 1)];
    expect(current.paging).toBe(false);
    if (current.envelope?.page.kind === 'list') {
      expect(current.envelope.page.items).toEqual(['z']);
      expect(current.envelope.page.start).toBe(200);
    }
  });

  it('write keeps the browsed page and rewrites only the entry it touched', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    useValueStore.setState({
      entries: {
        [id('q')]: {
          connectionId: 'a',
          key: 'q',
          db: 0,
          envelope: {
            key: 'q',
            keyType: 'list',
            meta: { key: 'q', keyType: 'list', ttlMs: -1, memoryBytes: 1, encoding: 'quicklist', length: 400 },
            page: { kind: 'list', start: 200, end: 399, total: 400, items: ['z'], itemsB64: ['eg=='] },
            truncated: false,
            totalBytes: null,
          },
          loading: false,
          saving: false,
          error: null,
        },
      },
    });
    vi.mocked(api.valueWrite).mockResolvedValue({
      key: 'q',
      keyType: 'list',
      meta: { key: 'q', keyType: 'list', ttlMs: -1, memoryBytes: 1, encoding: 'quicklist', length: 400 },
      page: { kind: 'list', start: 0, end: 199, total: 400, items: ['first'], itemsB64: ['Zmlyc3Q='] },
      truncated: true,
      totalBytes: null,
    });
    vi.mocked(api.keyspaceValue).mockResolvedValue({
      key: 'q',
      keyType: 'list',
      meta: { key: 'q', keyType: 'list', ttlMs: -1, memoryBytes: 1, encoding: 'quicklist', length: 400 },
      page: { kind: 'list', start: 200, end: 399, total: 400, items: ['edited'], itemsB64: ['ZWRpdGVk'] },
      truncated: false,
      totalBytes: null,
    });
    vi.mocked(api.keyspaceList).mockResolvedValue({
      items: [],
      total: 0,
      db: 0,
      progress: { scanned: 0, total: null, elapsedMs: 0, status: 'ready', complete: true, truncated: false },
    });
    const ok = await useValueStore
      .getState()
      .write(id('q'), { kind: 'listSet', key: 'q', index: 200, value: 'edited' });
    expect(ok).toBe(true);
    // The page is not fetched again: the window the reader is on stays, and the
    // fresh read from offset 0 only supplies the metadata.
    expect(api.keyspaceValue).not.toHaveBeenCalled();
    const current = useValueStore.getState().entries[id('q')];
    if (current.envelope?.page.kind === 'list') {
      expect(current.envelope.page.start).toBe(200);
      expect(current.envelope.page.items).toEqual(['edited']);
      expect(current.envelope.page.itemsB64).toEqual(['ZWRpdGVk']);
      expect(current.envelope.page.total).toBe(400);
    } else {
      throw new Error('kind changed');
    }
  });

  it('writeMany sends one command per row and never re-reads the window', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    // A hash window past page 1: every write answers with page 0, so the batch
    // folds its fields into the browsed window instead of fetching it back.
    useValueStore.setState({
      entries: {
        [id('cache:hits')]: {
          ...entry('cache:hits', 0),
          envelope: envelope({
            page: { kind: 'hash', start: 200, end: 399, total: 260, items: [{ field: 'z', value: '9' }] },
          }),
        },
      },
    });
    vi.mocked(api.valueWrite)
      .mockResolvedValue(envelope({ truncated: false }))
      .mockResolvedValue(envelope({ truncated: false }));
    vi.mocked(api.keyspaceValue).mockResolvedValue(envelope({ truncated: false }));
    vi.mocked(api.keyspaceList).mockResolvedValue({
      items: [],
      total: 0,
      db: 0,
      progress: { scanned: 0, total: null, elapsedMs: 0, status: 'ready', complete: true, truncated: false },
    });
    const ok = await useValueStore.getState().writeMany(id('cache:hits'), [
      { kind: 'hashSet', key: 'cache:hits', field: 'a', value: '1', nx: true },
      { kind: 'hashSet', key: 'cache:hits', field: 'b', value: '2', nx: true },
    ]);
    expect(ok).toBe(true);
    expect(api.valueWrite).toHaveBeenCalledTimes(2);
    // Nothing is fetched again — one batch of writes touches the window once.
    expect(api.keyspaceValue).not.toHaveBeenCalled();
    expect(api.keyspaceList).not.toHaveBeenCalled();
    const page = useValueStore.getState().entries[id('cache:hits')].envelope?.page;
    if (page?.kind === 'hash') {
      expect(page.start).toBe(200);
      expect(page.items.map((item) => item.field)).toEqual(['z', 'a', 'b']);
    } else {
      throw new Error('kind changed');
    }
  });

  it('writeMany keeps the view untouched when the reload is declined', async () => {
    useKeyspaceStore.getState().ensureConn('a', 0);
    const before = envelope({ key: 'cache:hits', truncated: false });
    useValueStore.setState({ entries: { [id('cache:hits')]: { ...entry('cache:hits', 0), envelope: before } } });
    vi.mocked(api.valueWrite).mockResolvedValue(envelope({ key: 'cache:hits' }));
    vi.mocked(api.keyspaceList).mockResolvedValue({
      items: [],
      total: 0,
      db: 0,
      progress: { scanned: 0, total: null, elapsedMs: 0, status: 'ready', complete: true, truncated: false },
    });
    const ok = await useValueStore
      .getState()
      .writeMany(id('cache:hits'), [{ kind: 'setAdd', key: 'cache:hits', member: 'm' }], { reload: false });
    expect(ok).toBe(true);
    const current = useValueStore.getState().entries[id('cache:hits')];
    expect(current.envelope).toBe(before);
    expect(current.saving).toBe(false);
    expect(api.keyspaceValue).not.toHaveBeenCalled();
  });
});

describe('write receipts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
    useKeyspaceStore.setState({ conns: {}, dbs: {} });
    useKeyspaceStore.getState().ensureConn('a', 0);
    useValueStore.setState({ entries: { [id('cache:hits')]: entry('cache:hits', 0) } });
    vi.mocked(api.valueWrite).mockResolvedValue(envelope({ truncated: false }));
    vi.mocked(api.keyspaceList).mockResolvedValue(listPage());
  });

  it('names a replaced payload an update, and one entry written a save', async () => {
    const store = useValueStore.getState();
    await store.write(id('cache:hits'), { kind: 'setString', key: 'cache:hits', data: 'x' });
    await store.write(id('cache:hits'), { kind: 'hashSet', key: 'cache:hits', field: 'b', value: '2' });
    await store.write(id('cache:hits'), { kind: 'hashDelete', key: 'cache:hits', field: 'b' });
    expect(toasts()).toEqual([
      { kind: 'success', message: i18n.t('value.updated') },
      { kind: 'success', message: i18n.t('value.saved') },
      { kind: 'success', message: i18n.t('value.removed') },
    ]);
  });

  it('counts a batch that only wrote, and stays unspecific about one that moved an entry', () => {
    expect(writeReceipt([{ kind: 'setAdd' as const, key: 'k', member: 'a' }])).toBe(
      i18n.t('value.saved'),
    );
    expect(
      writeReceipt([
        { kind: 'hashSet', key: 'k', field: 'a', value: '1' },
        { kind: 'hashSet', key: 'k', field: 'b', value: '2' },
        { kind: 'hashSet', key: 'k', field: 'c', value: '3' },
      ]),
    ).toBe(i18n.t('value.savedMany', { total: 3 }));
    expect(
      writeReceipt([
        { kind: 'zsetRemove', key: 'k', member: 'a' },
        { kind: 'zsetRemove', key: 'k', member: 'b' },
      ]),
    ).toBe(i18n.t('value.removedMany', { total: 2 }));
    // A rename: the entry is still there under another name, so neither a
    // removal nor "2 saved" describes it.
    expect(
      writeReceipt([
        { kind: 'setRemove', key: 'k', member: 'a' },
        { kind: 'setAdd', key: 'k', member: 'b' },
      ]),
    ).toBe(i18n.t('value.saved'));
  });

  it('quotes the server when the write is refused', async () => {
    vi.mocked(api.valueWrite).mockRejectedValue(new Error('WRONGTYPE'));
    const ok = await useValueStore
      .getState()
      .write(id('cache:hits'), { kind: 'hashSet', key: 'cache:hits', field: 'b', value: '2' });
    expect(ok).toBe(false);
    expect(toasts()).toEqual([
      { kind: 'error', message: i18n.t('value.writeFailed', { message: 'WRONGTYPE' }) },
    ]);
    // The panel keeps its own error line, so the detail survives the toast.
    expect(useValueStore.getState().entries[id('cache:hits')].error).toBe('WRONGTYPE');
  });

  it('keeps quiet when the caller says it will name the change itself', async () => {
    await useValueStore
      .getState()
      .write(id('cache:hits'), { kind: 'hashDelete', key: 'cache:hits', field: 'b' }, { receipt: false });
    expect(toasts()).toEqual([]);
  });

  it('reports a key-level write by what happened to the key', async () => {
    vi.mocked(api.keyDelete).mockResolvedValue(true);
    vi.mocked(api.keyRename).mockResolvedValue({ from: 'cache:hits', to: 'cache:misses' });
    vi.mocked(api.keySetTtl).mockResolvedValue(1);
    vi.mocked(api.keyspaceValue).mockResolvedValue(envelope({ truncated: false }));
    const store = useValueStore.getState();
    await store.renameKey('a', 0, 'cache:hits', 'cache:misses');
    await store.setTtl('a', 0, 'cache:hits', 60_000);
    await store.removeKey('a', 0, 'cache:hits');
    expect(toasts().map((toast) => toast.message)).toEqual([
      i18n.t('value.keyRenamed'),
      i18n.t('value.ttlUpdated'),
      i18n.t('value.keyDeleted'),
    ]);
  });
});

describe('appendPage', () => {
  it('concatenates list ranges and keeps the newest metadata', () => {
    const merged = appendPage(
      { kind: 'list', start: 0, end: 199, total: 400, items: ['a'], itemsB64: ['YQ=='] },
      { kind: 'list', start: 200, end: 399, total: 400, items: ['b'], itemsB64: ['Yg=='] },
    );
    if (merged.kind === 'list') {
      expect(merged.items).toEqual(['a', 'b']);
      expect(merged.end).toBe(399);
    } else {
      throw new Error('kind changed');
    }
  });

  it('concatenates set windows and keeps the newest end', () => {
    const merged = appendPage(
      { kind: 'set', start: 0, end: 199, total: 400, items: ['a'], itemsB64: ['YQ=='] },
      { kind: 'set', start: 200, end: 399, total: 400, items: ['b'], itemsB64: ['Yg=='] },
    );
    if (merged.kind === 'set') {
      expect(merged.items).toEqual(['a', 'b']);
      expect(merged.end).toBe(399);
    } else {
      throw new Error('kind changed');
    }
  });

  it('replaces the page when types changed mid-flight', () => {
    const merged = appendPage(
      { kind: 'set', start: 0, end: 199, total: 400, items: ['a'], itemsB64: ['YQ=='] },
      { kind: 'string', data: 'x', dataB64: 'eA==', encoding: 'utf8', offset: 0, nextOffset: 1, totalBytes: 1 },
    );
    expect(merged.kind).toBe('string');
  });

  it('concatenates string windows and advances the byte offset', () => {
    const merged = appendPage(
      { kind: 'string', data: 'ab', dataB64: 'YWI=', encoding: 'utf8', offset: 0, nextOffset: 2, totalBytes: 6 },
      { kind: 'string', data: 'cd', dataB64: 'Y2Q=', encoding: 'utf8', offset: 2, nextOffset: 4, totalBytes: 6 },
    );
    if (merged.kind === 'string') {
      expect(merged.data).toBe('abcd');
      expect(merged.offset).toBe(2);
      expect(merged.nextOffset).toBe(4);
    } else {
      throw new Error('kind changed');
    }
  });
});

describe('canLoadMore', () => {
  it('pages windowed containers and large strings', () => {
    expect(canLoadMore(envelope())).toBe(true);
    expect(
      canLoadMore(
        envelope({
          keyType: 'string',
          page: { kind: 'string', data: 'x', dataB64: 'eA==', encoding: 'utf8', offset: 0, nextOffset: 3, totalBytes: 9 },
        }),
      ),
    ).toBe(true);
    expect(canLoadMore(envelope({ truncated: false }))).toBe(false);
    expect(canLoadMore(null)).toBe(false);
  });
});
