import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type { BulkSettledEvent } from '../lib/types';
import { selectionSize, useBatchStore, SWEEP_MIN } from './batch';
import { useInspectorStore } from './inspector';
import { useKeyspaceStore } from './keyspace';

vi.mock('../lib/ipc', () => ({
  api: {
    bulkStart: vi.fn(),
    bulkCancel: vi.fn(),
    keysCopyAcross: vi.fn(),
    keysMoveToDb: vi.fn(),
    keyRenameMany: vi.fn(),
    keyDeleteMany: vi.fn(),
    keyspaceKeysUnder: vi.fn(),
    keyspaceList: vi.fn(),
    keyspaceSearch: vi.fn(),
    keyspaceValue: vi.fn(),
    keyspaceTree: vi.fn(),
    keyspaceDbSizes: vi.fn(),
    valueWrite: vi.fn(),
    // The corner window reads the backend's rows after a job is registered;
    // nothing in these tests watches that list.
    jobList: vi.fn(() => Promise.resolve([])),
    jobCounts: vi.fn(() => Promise.resolve({ running: 0, queued: 0, failed: 0 })),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

const scope = (id: string, db: number) => `${id}:${db}`;
const progress = (id: string, db: number) => useBatchStore.getState().progress[scope(id, db)];
const selected = (id: string, db: number) => useBatchStore.getState().selected[scope(id, db)];

/** Deliver the one event a job ends with, the way `App` forwards it. */
function settle(
  id: string,
  db: number,
  job: string,
  tally: Pick<BulkSettledEvent, 'done' | 'total' | 'affected'> &
    Partial<Pick<BulkSettledEvent, 'cancelled' | 'error' | 'failed' | 'failures'>>,
) {
  useBatchStore.getState().applySettled({
    job,
    id,
    db,
    cancelled: false,
    failed: 0,
    failures: [],
    error: null,
    ...tally,
  });
}

/**
 * Seed one database as if the browser had expanded a folder, so a refresh can
 * be observed re-reading that cached tree level. `loaded` is what a folder's
 * checkbox is judged against — a stale one is the bug this guards.
 */
function seedBrowsedDb(connectionId: string, db: number, prefixes: string[]) {
  useKeyspaceStore.getState().ensureConn(connectionId, db);
  // Opening the database is what creates its entry: `ensureConn` only seeds the
  // first one a connection lands on, so a second db would otherwise be listed
  // as browsed with a half-built entry.
  useKeyspaceStore.getState().toggleDb(connectionId, db);
  const key = `${connectionId}:${db}`;
  const entry = useKeyspaceStore.getState().dbs[key];
  useKeyspaceStore.setState({
    dbs: {
      ...useKeyspaceStore.getState().dbs,
      [key]: {
        ...entry,
        treeByPrefix: Object.fromEntries(
          prefixes.map((prefix) => [prefix, { nodes: [], hasMore: false, loaded: 0 }]),
        ),
      },
    },
  });
}

describe('batch store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // `forget` also releases the scopes a previous test left in flight — a copy
    // that was handed to a job is only released by its settled event, and a
    // test that stops before delivering one must not block the next.
    useBatchStore.getState().forget('a');
    useBatchStore.getState().forget('b');
    useBatchStore.setState({
      selected: {},
      sweeps: {},
      progress: {},
      section: null,
      renameSeed: null,
    });
    useKeyspaceStore.setState({ conns: {}, dbs: {}, dbSizes: {} });
    useInspectorStore.setState({ byConn: {}, unsaved: {} });
    vi.mocked(api.keyspaceList).mockResolvedValue({
      items: [],
      total: 0,
      db: 0,
      progress: { scanned: 0, total: null, elapsedMs: 0, status: 'ready', complete: true, truncated: false },
    });
    vi.mocked(api.keyspaceTree).mockResolvedValue({ nodes: [], hasMore: false, offset: 0 });
    vi.mocked(api.keyspaceDbSizes).mockResolvedValue([]);
  });

  it('toggle adds then removes a key from the scoped selection', () => {
    useBatchStore.getState().toggle('a', 0, 'k1');
    expect(selected('a', 0)).toEqual(['k1']);
    useBatchStore.getState().toggle('a', 0, 'k1');
    expect(selected('a', 0)).toEqual([]);
  });

  it('selections are isolated per database', () => {
    useBatchStore.getState().toggle('a', 0, 'k1');
    useBatchStore.getState().toggle('a', 1, 'k2');
    expect(selected('a', 0)).toEqual(['k1']);
    expect(selected('a', 1)).toEqual(['k2']);
  });

  it('a group a row menu asked for holds until the panel is cleared', () => {
    // A row's menu selects its keys and names the group in one click; the panel
    // must open on that group rather than its first one.
    useBatchStore.getState().setSection('rename', 'center_spac_detail');
    expect(useBatchStore.getState().section).toBe('rename');
    // The row also names what its rename fields start from.
    expect(useBatchStore.getState().renameSeed).toBe('center_spac_detail');

    // Picking a group in the panel is not aimed at a row, so it seeds nothing.
    useBatchStore.getState().setSection('export');
    expect(useBatchStore.getState().renameSeed).toBeNull();

    // Closing the panel hands the next one back to its first group.
    useBatchStore.getState().clear('a', 0);
    expect(useBatchStore.getState().section).toBeNull();
  });

  it('run is a no-op without a selection', async () => {
    await useBatchStore.getState().run('a', 0, 'delete');
    expect(api.bulkStart).not.toHaveBeenCalled();
  });

  it('a delete hands the whole selection over as one job', async () => {
    const keys = Array.from({ length: 12_000 }, (_, index) => `k${index}`);
    useBatchStore.getState().selectMany('a', 0, keys);
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 12_000 });

    await useBatchStore.getState().run('a', 0, 'delete');

    // One call, every name: the slicing and the waiting happen in the backend.
    expect(api.bulkStart).toHaveBeenCalledTimes(1);
    expect(api.bulkStart).toHaveBeenCalledWith(
      'a',
      0,
      { kind: 'delete' },
      { mode: 'keys', keys },
      false,
    );
    expect(progress('a', 0)).toMatchObject({ running: true, job: 'j1', total: 12_000 });
    // The selection stays until the job settles, so the bar keeps its count.
    expect(selected('a', 0)).toHaveLength(12_000);
    settle('a', 0, 'j1', { done: 12_000, total: 12_000, affected: 11_990 });
  });

  it('the meter follows the job events and the settle clears the selection', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1', 'k2']);
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 2 });

    await useBatchStore.getState().run('a', 0, 'delete');
    useBatchStore.getState().applyProgress({
      job: 'j1',
      id: 'a',
      db: 0,
      done: 1,
      total: 2,
      affected: 1,
    });
    expect(progress('a', 0)).toMatchObject({ running: true, done: 1, affected: 1 });

    settle('a', 0, 'j1', { done: 2, total: 2, affected: 2 });
    expect(progress('a', 0)).toMatchObject({ running: false, done: 2, affected: 2 });
    expect(selected('a', 0)).toEqual([]);
  });

  it('an event for a job this window never started is ignored', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 1 });
    await useBatchStore.getState().run('a', 0, 'delete');

    useBatchStore.getState().applySettled({
      job: 'other',
      id: 'a',
      db: 0,
      done: 1,
      total: 1,
      affected: 1,
      cancelled: false,
      failed: 0,
      failures: [],
      error: null,
    });

    // Another window's job must not wipe this one's meter or its selection.
    expect(progress('a', 0)).toMatchObject({ running: true, job: 'j1' });
    expect(selected('a', 0)).toEqual(['k1']);
    settle('a', 0, 'j1', { done: 1, total: 1, affected: 1 });
  });

  it('a stopped job keeps its tally, says so, and asks the backend to stop', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1', 'k2']);
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 2 });
    await useBatchStore.getState().run('a', 0, 'delete');

    useBatchStore.getState().cancel('a', 0);

    expect(api.bulkCancel).toHaveBeenCalledWith('j1');
    expect(progress('a', 0)).toMatchObject({ running: false, cancelled: true });

    settle('a', 0, 'j1', { done: 1, total: 2, affected: 1, cancelled: true });
    expect(progress('a', 0)).toMatchObject({ done: 1, affected: 1, cancelled: true });
  });

  it('an ipc failure leaves its reason on the meter and frees the scope', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.bulkStart).mockRejectedValueOnce(new Error('boom'));
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j2', total: 1 });

    await useBatchStore.getState().run('a', 0, 'delete');
    expect(progress('a', 0)).toMatchObject({ running: false, error: 'boom' });

    // The failed run released the scope, so the next one is not refused.
    await useBatchStore.getState().run('a', 0, 'delete');
    expect(api.bulkStart).toHaveBeenCalledTimes(2);
    settle('a', 0, 'j2', { done: 1, total: 1, affected: 1 });
  });

  it('a settled delete re-reads every cached tree level and the key counts', async () => {
    seedBrowsedDb('a', 0, ['', 'user:']);
    useBatchStore.getState().selectMany('a', 0, ['user:1']);
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 1 });

    await useBatchStore.getState().run('a', 0, 'delete');
    settle('a', 0, 'j1', { done: 1, total: 1, affected: 1 });
    // The refresh is fired without awaiting it; let its reads land.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Refreshing only the flat row list left deleted keys in the tree, which
    // kept a folder's checkbox from ever reaching its stale keyCount.
    expect(api.keyspaceTree).toHaveBeenCalledWith('a', 0, '', ':', 0, expect.any(Number), undefined);
    expect(api.keyspaceTree).toHaveBeenCalledWith(
      'a',
      0,
      'user:',
      ':',
      0,
      expect.any(Number),
      undefined,
    );
    expect(api.keyspaceDbSizes).toHaveBeenCalledWith('a');
  });

  it('ttl hands over the milliseconds, and persist clears the expiry', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 1 });

    await useBatchStore.getState().run('a', 0, 'ttl', { ttlMs: 60_000 });
    expect(api.bulkStart).toHaveBeenCalledWith(
      'a',
      0,
      { kind: 'ttl', ttlMs: 60_000 },
      { mode: 'keys', keys: ['k1'] },
      false,
    );
    settle('a', 0, 'j1', { done: 1, total: 1, affected: 1 });

    // The run cleared the selection, so the second action starts from a fresh one.
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    await useBatchStore.getState().run('a', 0, 'persist');
    expect(api.bulkStart).toHaveBeenLastCalledWith(
      'a',
      0,
      { kind: 'ttl', ttlMs: null },
      { mode: 'keys', keys: ['k1'] },
      false,
    );
    settle('a', 0, 'j1', { done: 1, total: 1, affected: 1 });
  });

  it('a big select-all sweeps instead of shipping the names', async () => {
    const names = Array.from({ length: SWEEP_MIN }, (_, n) => `user:${n}`);
    vi.mocked(api.keyspaceKeysUnder).mockResolvedValue({ keys: names, truncated: false });
    await useBatchStore
      .getState()
      .selectAllMatching('a', 0, { search: '', type: null, exact: false, glob: false });
    expect(selected('a', 0)).toHaveLength(SWEEP_MIN);

    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: SWEEP_MIN });
    await useBatchStore.getState().run('a', 0, 'delete');

    // The filter travels, the names do not.
    expect(api.bulkStart).toHaveBeenCalledWith(
      'a',
      0,
      { kind: 'delete' },
      {
        mode: 'sweep',
        search: '',
        keyType: null,
        exact: false,
        glob: false,
        prefix: null,
        extra: [],
        expected: SWEEP_MIN,
      },
      false,
    );
    settle('a', 0, 'j1', { done: SWEEP_MIN, total: SWEEP_MIN, affected: SWEEP_MIN });
  });

  it('a folder ticked whole sweeps its prefix instead of listing it', async () => {
    const size = SWEEP_MIN + 1;
    await useBatchStore.getState().selectSubtree('a', 0, 'user:', 'user', true, size);

    // Nothing is listed at any size: the prefix is the selection, and the
    // folder's own key rides along as the one name that prefix misses.
    expect(api.keyspaceKeysUnder).not.toHaveBeenCalled();
    expect(selected('a', 0)).toEqual([]);
    const marked = useBatchStore.getState();
    expect(selectionSize(marked.selected, marked.sweeps, 'a:0')).toBe(size);

    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: size });
    await useBatchStore.getState().run('a', 0, 'delete');

    expect(api.bulkStart).toHaveBeenCalledWith(
      'a',
      0,
      { kind: 'delete' },
      {
        mode: 'sweep',
        search: '',
        keyType: null,
        exact: false,
        glob: false,
        prefix: 'user:',
        extra: ['user'],
        expected: size,
      },
      false,
    );
    settle('a', 0, 'j1', { done: size, total: size, affected: size });
  });

  it('a group that needs names reads out a swept folder, keeping the prefix', async () => {
    await useBatchStore.getState().selectSubtree('a', 0, 'user:', 'user', true, SWEEP_MIN);
    vi.mocked(api.keyspaceKeysUnder).mockResolvedValue({
      keys: ['user:1', 'user:2'],
      truncated: false,
    });

    await useBatchStore.getState().fillNames('a', 0);

    // The folder's own key is not under the prefix, so it comes along by name.
    expect(selected('a', 0).sort()).toEqual(['user', 'user:1', 'user:2']);
    expect(useBatchStore.getState().sweeps['a:0']?.prefix).toBe('user:');

    // A delete still walks the prefix rather than shipping what was read.
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 3 });
    await useBatchStore.getState().run('a', 0, 'delete');
    expect(vi.mocked(api.bulkStart).mock.calls[0][3]).toMatchObject({
      mode: 'sweep',
      prefix: 'user:',
    });
    settle('a', 0, 'j1', { done: 3, total: 3, affected: 3 });
  });

  it('a list that is already named is not read a second time', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);

    await useBatchStore.getState().fillNames('a', 0);

    expect(api.keyspaceKeysUnder).not.toHaveBeenCalled();
    expect(selected('a', 0)).toEqual(['k1']);
  });

  it('unticking a swept folder drops the prefix it stands for', async () => {
    await useBatchStore.getState().selectSubtree('a', 0, 'user:', 'user', true, SWEEP_MIN);
    await useBatchStore.getState().selectSubtree('a', 0, 'user:', 'user', false, SWEEP_MIN);

    // Its name list is empty, so an edit of that list could not clear it.
    const marked = useBatchStore.getState();
    expect(marked.sweeps['a:0']).toBeUndefined();
    expect(selectionSize(marked.selected, marked.sweeps, 'a:0')).toBe(0);
  });

  it('a quiet delete asks for the tally only, and says so on the meter', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1', 'k2']);
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 2 });

    await useBatchStore.getState().run('a', 0, 'delete', { quiet: true });

    expect(api.bulkStart).toHaveBeenCalledWith(
      'a',
      0,
      { kind: 'delete' },
      { mode: 'keys', keys: ['k1', 'k2'] },
      true,
    );
    // The bar hides its meter while this is set: no events are coming.
    expect(progress('a', 0)).toMatchObject({ running: true, quiet: true, total: 2 });
    settle('a', 0, 'j1', { done: 2, total: 2, affected: 2 });
  });

  it('a settled sweep closes a key its prefix covers', async () => {
    seedBrowsedDb('a', 0, ['', 'user:']);
    await useBatchStore.getState().selectSubtree('a', 0, 'user:', 'user:', true, SWEEP_MIN);
    useKeyspaceStore.getState().selectKey('a', 0, 'user:7');
    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: SWEEP_MIN });

    await useBatchStore.getState().run('a', 0, 'delete');
    settle('a', 0, 'j1', { done: SWEEP_MIN, total: SWEEP_MIN, affected: SWEEP_MIN });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // A sweep carries no names, so its prefix is what answers for the key.
    expect(useKeyspaceStore.getState().conns['a']?.selectedKey).toBeNull();
  });

  it('a small select-all ships the names, which beats walking the keyspace', async () => {
    vi.mocked(api.keyspaceList).mockResolvedValue({
      items: [
        { key: 'user:1', keyType: 'string', ttlMs: -1, memoryBytes: null },
        { key: 'user:2', keyType: 'string', ttlMs: -1, memoryBytes: null },
      ],
      total: 2,
      db: 0,
      progress: { scanned: 2, total: 2, elapsedMs: 1, status: 'ready', complete: true, truncated: false },
    });
    await useBatchStore
      .getState()
      .selectAllMatching('a', 0, { search: 'user:', type: null, exact: false, glob: false });

    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: 2 });
    await useBatchStore.getState().run('a', 0, 'delete');

    // A walk reads every key in the database; two names are cheaper to send.
    expect(api.bulkStart).toHaveBeenCalledWith(
      'a',
      0,
      { kind: 'delete' },
      { mode: 'keys', keys: ['user:1', 'user:2'] },
      false,
    );
    settle('a', 0, 'j1', { done: 2, total: 2, affected: 2 });
  });

  it('ticking a row turns a swept selection back into a name list', async () => {
    const names = Array.from({ length: SWEEP_MIN }, (_, n) => `user:${n}`);
    vi.mocked(api.keyspaceKeysUnder).mockResolvedValue({ keys: names, truncated: false });
    await useBatchStore
      .getState()
      .selectAllMatching('a', 0, { search: '', type: null, exact: false, glob: false });
    useBatchStore.getState().toggle('a', 0, 'user:0');

    vi.mocked(api.bulkStart).mockResolvedValue({ job: 'j1', total: SWEEP_MIN - 1 });
    await useBatchStore.getState().run('a', 0, 'delete');

    // A hand-edited selection no longer equals the filter's result, so the
    // names go over as they are — and they still fit under the sweep threshold's
    // opposite case: they are the selection, not the walk.
    const selection = vi.mocked(api.bulkStart).mock.calls[0][3];
    expect(selection.mode).toBe('keys');
    if (selection.mode === 'keys') {
      expect(selection.keys).toHaveLength(SWEEP_MIN - 1);
      expect(selection.keys).not.toContain('user:0');
    }
    settle('a', 0, 'j1', {
      done: SWEEP_MIN - 1,
      total: SWEEP_MIN - 1,
      affected: SWEEP_MIN - 1,
    });
  });

  it('a copy into another database of this connection is one job', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j2', total: 1 });

    await useBatchStore.getState().run('a', 0, 'copy', { targetDb: 5 });

    // Replace defaults to true (overwrite), matching the panel's default, and
    // the two ends are named so the backend can pick `COPY` or `DUMP`.
    expect(api.keysCopyAcross).toHaveBeenCalledWith('a', 0, 'a', 5, ['k1'], true, 'payload');
  });

  it('a copy threads an explicit skip (replace: false) through', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j3', total: 1 });

    await useBatchStore.getState().run('a', 0, 'copy', { targetDb: 5, replace: false });

    expect(api.keysCopyAcross).toHaveBeenCalledWith('a', 0, 'a', 5, ['k1'], false, 'payload');
  });

  it('a big copy is one job, not one call per slice', async () => {
    const keys = Array.from({ length: 12_000 }, (_, index) => `k${index}`);
    useBatchStore.getState().selectMany('a', 0, keys);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j4', total: 12_000 });

    await useBatchStore.getState().run('a', 0, 'copy', { targetDb: 5 });

    // The names cross the bridge once; the slicing happens where the round
    // trips do, so a run of any size costs the window a single call.
    expect(api.keysCopyAcross).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.keysCopyAcross).mock.calls[0][4]).toHaveLength(12_000);
  });

  it('a move into another database of this connection is one job', async () => {
    const keys = Array.from({ length: 12_000 }, (_, index) => `k${index}`);
    useBatchStore.getState().selectMany('a', 0, keys);
    vi.mocked(api.keysMoveToDb).mockResolvedValue({ job: 'm1', total: 12_000 });

    await useBatchStore.getState().run('a', 0, 'move', { targetDb: 5 });

    // The names cross the bridge once: the originals go as their copies land,
    // and a stop in the middle is the backend's business to report.
    expect(api.keysMoveToDb).toHaveBeenCalledTimes(1);
    expect(api.keysMoveToDb).toHaveBeenCalledWith('a', 0, 5, keys, true);
    expect(progress('a', 0)).toMatchObject({
      running: true,
      kind: 'move',
      job: 'm1',
      total: 12_000,
      target: { conn: 'a', db: 5 },
    });

    settle('a', 0, 'm1', { done: 12_000, total: 12_000, affected: 12_000 });
    expect(progress('a', 0)).toMatchObject({ running: false, done: 12_000, affected: 12_000 });
  });

  it('a stopped move asks the backend job to stop', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keysMoveToDb).mockResolvedValue({ job: 'm2', total: 1 });

    await useBatchStore.getState().run('a', 0, 'move', { targetDb: 5 });
    useBatchStore.getState().cancel('a', 0);

    expect(api.bulkCancel).toHaveBeenCalledWith('m2');
    expect(progress('a', 0)).toMatchObject({ running: false, cancelled: true });
  });

  it('a stopped copy asks the backend job to stop', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j5', total: 1 });

    await useBatchStore.getState().run('a', 0, 'copy', { targetDb: 5 });
    useBatchStore.getState().cancel('a', 0);

    // The slice boundary is the job's business now, so the stop goes to it.
    expect(api.bulkCancel).toHaveBeenCalledWith('j5');
    expect(progress('a', 0)).toMatchObject({ running: false, cancelled: true });
  });

  it('the inspector migrates one key without touching the selection', async () => {
    useBatchStore.getState().selectMany('a', 0, ['other']);
    useInspectorStore.getState().open('a', 0, 'k1');
    vi.mocked(api.keysMoveToDb).mockResolvedValue({ job: 'm3', total: 1 });

    await useBatchStore
      .getState()
      .migrateKey('a', 0, 'k1', 'move', { targetDb: 5, replace: true });

    // One key crosses on its own: the checkboxes a panel run owns stay as they
    // were, and the batch meter never learns about this job.
    expect(api.keysMoveToDb).toHaveBeenCalledWith('a', 0, 5, ['k1'], true);
    expect(selected('a', 0)).toEqual(['other']);
    expect(progress('a', 0)).toBeUndefined();

    // The destination accepted it, so the inspector has nothing left to read.
    settle('a', 0, 'm3', { done: 1, total: 1, affected: 1 });
    expect(useInspectorStore.getState().byConn.a?.tabs ?? []).toHaveLength(0);
    expect(progress('a', 0)).toBeUndefined();
  });

  it('a copy across connections leaves the source key open', async () => {
    useInspectorStore.getState().open('a', 0, 'k1');
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j8', total: 1 });

    await useBatchStore
      .getState()
      .migrateKey('a', 0, 'k1', 'copy', { targetDb: 3, targetConn: 'b', replace: false });

    expect(api.keysCopyAcross).toHaveBeenCalledWith('a', 0, 'b', 3, ['k1'], false);

    // Only a move takes the original away; a copy leaves the panel reading it.
    settle('a', 0, 'j8', { done: 1, total: 1, affected: 1 });
    expect(useInspectorStore.getState().byConn.a?.tabs ?? []).toHaveLength(1);
  });

  it('a move never crosses connections', async () => {
    await useBatchStore
      .getState()
      .migrateKey('a', 0, 'k1', 'move', { targetDb: 3, targetConn: 'b', replace: true });

    // A move would have to take the key off another server it cannot reach.
    expect(api.keysMoveToDb).not.toHaveBeenCalled();
    expect(api.keysCopyAcross).not.toHaveBeenCalled();
  });

  it('a rename re-reads the database area too', async () => {
    seedBrowsedDb('a', 0, ['']);
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keyRenameMany).mockResolvedValue({ renamed: 1, conflicts: [] });

    await useBatchStore
      .getState()
      .renameSelected('a', 0, ['k1'], { mode: 'prefix', find: '', replace: '', text: 'app:' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(api.keyspaceTree).toHaveBeenCalledWith('a', 0, '', ':', 0, expect.any(Number), undefined);
    expect(api.keyspaceDbSizes).toHaveBeenCalledWith('a');
  });

  it('a stopped rename ends at the next chunk and reports how far it got', async () => {
    const keys = Array.from({ length: 12_000 }, (_, index) => `k${index}`);
    useBatchStore.getState().selectMany('a', 0, keys);
    let stop = false;
    vi.mocked(api.keyRenameMany).mockImplementation(async (_id, _db, pairs) => {
      // The operator's stop lands while the first chunk is being reported.
      stop = true;
      return { renamed: pairs.length, conflicts: [] };
    });
    const painted: number[] = [];

    const result = await useBatchStore
      .getState()
      .renameSelected('a', 0, keys, { mode: 'prefix', find: '', replace: '', text: 'app:' }, {
        stopped: () => stop,
        onProgress: (done) => painted.push(done),
      });

    expect(api.keyRenameMany).toHaveBeenCalledTimes(1);
    // The outcome says one slice of the selection was renamed, so the strip can
    // report a stop instead of a finished run.
    expect(result).toMatchObject({ done: 5_000, renamed: 5_000, conflicts: [] });
    expect(painted).toEqual([5_000]);
  });

  it('a copy re-reads the target database when it is being browsed', async () => {
    seedBrowsedDb('a', 0, ['']);
    seedBrowsedDb('a', 5, ['']);
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j6', total: 1 });

    await useBatchStore.getState().run('a', 0, 'copy', { targetDb: 5 });
    settle('a', 0, 'j6', { done: 1, total: 1, affected: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const treeCalls = vi.mocked(api.keyspaceTree).mock.calls.map((call) => `${call[1]}:${call[2]}`);
    expect(treeCalls).toContain('0:');
    expect(treeCalls).toContain('5:');
  });

  it('a copy skips a target database that was never opened', async () => {
    seedBrowsedDb('a', 0, ['']);
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j7', total: 1 });

    await useBatchStore.getState().run('a', 0, 'copy', { targetDb: 7 });
    settle('a', 0, 'j7', { done: 1, total: 1, affected: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const treeCalls = vi.mocked(api.keyspaceTree).mock.calls.map((call) => call[1]);
    expect(treeCalls).not.toContain(7);
  });

  it('a copy into another connection becomes one backend job', async () => {
    seedBrowsedDb('a', 0, ['']);
    seedBrowsedDb('b', 3, ['']);
    useBatchStore.getState().selectMany('a', 0, ['k1', 'k2']);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j9', total: 2 });

    await useBatchStore.getState().run('a', 0, 'copy', { targetConn: 'b', targetDb: 3 });

    expect(api.keysCopyAcross).toHaveBeenCalledWith('a', 0, 'b', 3, ['k1', 'k2'], true, 'payload');
    // The backend carries the payload and feeds the meter through its events,
    // so no slice of names is shipped from here.
    expect(progress('a', 0)).toMatchObject({ running: true, job: 'j9', total: 2 });

    settle('a', 0, 'j9', { done: 2, total: 2, affected: 2 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The database it landed in is re-read even though it belongs to the other
    // connection, whose folders would otherwise keep counting what was there.
    const treeCalls = vi.mocked(api.keyspaceTree).mock.calls.map((call) => `${call[1]}:${call[2]}`);
    expect(treeCalls).toContain('3:');
    expect(progress('a', 0)).toMatchObject({ running: false, done: 2, affected: 2 });
  });

  it('a cross-connection copy threads the chosen rebuild mode', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j10', total: 1 });

    await useBatchStore
      .getState()
      .run('a', 0, 'copy', { targetConn: 'b', targetDb: 3, mode: 'rebuild' });

    expect(api.keysCopyAcross).toHaveBeenCalledWith('a', 0, 'b', 3, ['k1'], true, 'rebuild');
  });

  it('a copy settled with refused keys keeps the failure count and reasons', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keysCopyAcross).mockResolvedValue({ job: 'j11', total: 1 });

    await useBatchStore.getState().run('a', 0, 'copy', { targetConn: 'b', targetDb: 3 });
    settle('a', 0, 'j11', {
      done: 1,
      total: 1,
      affected: 0,
      failed: 1,
      failures: [{ key: 'k1', reason: 'payload version wrong' }],
    });

    expect(progress('a', 0)).toMatchObject({
      running: false,
      affected: 0,
      failed: 1,
      failures: [{ key: 'k1', reason: 'payload version wrong' }],
    });
  });

  it('a move into another connection is refused rather than run on the wrong server', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);

    await useBatchStore.getState().run('a', 0, 'move', { targetConn: 'b', targetDb: 3 });

    // Only a copy crosses instances: the destination's database number means
    // nothing on the source server, so neither path may run.
    expect(api.keysMoveToDb).not.toHaveBeenCalled();
    expect(api.keysCopyAcross).not.toHaveBeenCalled();
  });

  it('a selection is deleted key by key, the way a tree node is', async () => {
    seedBrowsedDb('a', 0, ['', 'user:']);
    useBatchStore.getState().selectMany('a', 0, ['user:1', 'user:2']);
    vi.mocked(api.keyDeleteMany).mockResolvedValue(2);

    const removed = await useBatchStore.getState().deleteSelection('a', 0);

    // The loop is this window's: each slice is one pipelined UNLINK, exactly as
    // a folder delete from the tree runs them.
    expect(api.keyDeleteMany).toHaveBeenCalledTimes(1);
    expect(api.keyDeleteMany).toHaveBeenCalledWith('a', 0, ['user:1', 'user:2']);
    expect(removed).toEqual(['user:1', 'user:2']);
    // The run owns the selection: the panel must not keep offering rows it is
    // already deleting.
    expect(selected('a', 0)).toEqual([]);
    // Every open level comes back with the page window and the counts.
    expect(api.keyspaceTree).toHaveBeenCalledWith('a', 0, '', ':', 0, expect.any(Number), undefined);
    expect(api.keyspaceTree).toHaveBeenCalledWith(
      'a',
      0,
      'user:',
      ':',
      0,
      expect.any(Number),
      undefined,
    );
    expect(api.keyspaceDbSizes).toHaveBeenCalledWith('a');
  });

  it('a folder ticked whole hands its names over before it deletes', async () => {
    await useBatchStore.getState().selectSubtree('a', 0, 'user:', 'user', true, SWEEP_MIN);
    vi.mocked(api.keyspaceKeysUnder).mockResolvedValue({
      keys: ['user:1', 'user:2'],
      truncated: false,
    });
    vi.mocked(api.keyDeleteMany).mockResolvedValue(3);

    const removed = await useBatchStore.getState().deleteSelection('a', 0);

    // The prefix is read out: the sweep kept its names in the index, and the
    // loop that deletes them runs here. The folder's own key rides along.
    expect(api.keyDeleteMany).toHaveBeenCalledWith('a', 0, ['user:1', 'user:2', 'user']);
    expect(removed).toEqual(['user:1', 'user:2', 'user']);
    expect(useBatchStore.getState().sweeps['a:0']).toBeUndefined();
  });

  it('a select-all delete reads the matches out before it starts', async () => {
    // A filtered "select everything" keeps the filter, not the names, so the
    // delete has to read them back page by page before the first slice.
    useBatchStore.setState({
      selected: { 'a:0': [] },
      sweeps: {
        'a:0': { search: 'user:', type: null, exact: false, glob: false },
      },
    });
    vi.mocked(api.keyspaceList)
      .mockResolvedValueOnce({
        items: [{ key: 'user:1', keyType: 'string', ttlMs: -1, memoryBytes: null }],
        total: 1,
        db: 0,
        progress: { scanned: 1, total: 1, elapsedMs: 0, status: 'ready', complete: true, truncated: false },
      })
      .mockResolvedValue({ items: [], total: 1, db: 0, progress: { scanned: 1, total: 1, elapsedMs: 0, status: 'ready', complete: true, truncated: false } });
    vi.mocked(api.keyDeleteMany).mockResolvedValue(1);

    await useBatchStore.getState().deleteSelection('a', 0);

    expect(api.keyDeleteMany).toHaveBeenCalledWith('a', 0, ['user:1']);
  });

  it('a failed slice leaves the reason to the caller', async () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    vi.mocked(api.keyDeleteMany).mockRejectedValue(new Error('boom'));

    const removed = await useBatchStore.getState().deleteSelection('a', 0);

    expect(removed).toBeNull();
  });

  it('forget drops every database of a connection', () => {
    useBatchStore.getState().selectMany('a', 0, ['k1']);
    useBatchStore.getState().selectMany('a', 1, ['k2']);
    useBatchStore.getState().forget('a');
    expect(useBatchStore.getState().selected[scope('a', 0)]).toBeUndefined();
    expect(useBatchStore.getState().selected[scope('a', 1)]).toBeUndefined();
  });
});