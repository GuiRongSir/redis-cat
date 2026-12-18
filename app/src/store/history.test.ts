import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_HISTORY_FILTER } from '../lib/history';
import { api } from '../lib/ipc';
import type { OperationPage, OperationRecord } from '../lib/types';
import { refreshHistory, useHistoryStore } from './history';

vi.mock('../lib/ipc', () => ({
  api: {
    historyQuery: vi.fn(),
    historyDelete: vi.fn(),
    historyClear: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: String(error instanceof Error ? error.message : String(error)),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

function record(id: string, connId = 'c1'): OperationRecord {
  return {
    id,
    connId,
    connName: 'Production',
    db: 0,
    kind: 'keyDelete',
    key: `session:${id}`,
    detail: null,
    status: 'ok',
    createdAt: 1,
  };
}

function page(ids: string[], total = ids.length): OperationPage {
  return { rows: ids.map((id) => record(id)), total };
}

/** The payload of the most recent call, so a test can read the query itself. */
function lastQuery() {
  const call = vi.mocked(api.historyQuery).mock.lastCall;
  if (!call) {
    throw new Error('historyQuery was never called');
  }
  return call[0];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((inner) => {
    resolve = inner;
  });
  return { promise, resolve };
}

describe('history store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHistoryStore.setState({
      rows: [],
      total: 0,
      loading: false,
      error: null,
      filter: EMPTY_HISTORY_FILTER,
      applied: EMPTY_HISTORY_FILTER,
      pageIndex: 0,
      pageSize: 100,
      sort: null,
      checkedIds: [],
    });
  });

  it('opens on the first page, newest first', async () => {
    vi.mocked(api.historyQuery).mockResolvedValue(page(['1', '2'], 340));
    await useHistoryStore.getState().reload();

    // No column is sorted, so the backend's own newest-first order is asked for.
    expect(lastQuery()).toMatchObject({ offset: 0, limit: 100, sortBy: null, sortDesc: null });
    const state = useHistoryStore.getState();
    expect(state.rows).toHaveLength(2);
    // The grid counts rows it cannot see, which is what the pager needs.
    expect(state.total).toBe(340);
    expect(state.loading).toBe(false);
  });

  it('releases a sorted column back to the order the rows arrived in', () => {
    vi.mocked(api.historyQuery).mockResolvedValue(page(['1'], 1));
    const { setSort } = useHistoryStore.getState();

    setSort('key', true);
    expect(useHistoryStore.getState().sort).toEqual({ id: 'key', desc: true });
    expect(lastQuery()).toMatchObject({ sortBy: 'key', sortDesc: true });

    // A null column is not "descending over nothing": it is no sort at all.
    setSort(null, false);
    expect(useHistoryStore.getState().sort).toBeNull();
    expect(lastQuery()).toMatchObject({ sortBy: null, sortDesc: null });
  });

  it('leaves the grid alone while the controls are being set', () => {
    vi.mocked(api.historyQuery).mockResolvedValue(page(['1'], 1));

    useHistoryStore.getState().patchFilter({ connId: 'c9' });
    expect(api.historyQuery).not.toHaveBeenCalled();
    // The draft is held, nothing about the page on view has moved.
    expect(useHistoryStore.getState().filter.connId).toBe('c9');
    expect(useHistoryStore.getState().applied.connId).toBeNull();
  });

  it('runs the draft as a new query from the first page', async () => {
    vi.mocked(api.historyQuery).mockResolvedValue(page(['1'], 1));
    useHistoryStore.setState({
      filter: { ...EMPTY_HISTORY_FILTER, connId: 'c9' },
      pageIndex: 4,
      checkedIds: ['1'],
    });

    useHistoryStore.getState().applyFilter();
    await vi.waitFor(() => expect(lastQuery().connId).toBe('c9'));
    const state = useHistoryStore.getState();
    expect(state.applied.connId).toBe('c9');
    expect(state.pageIndex).toBe(0);
    // A selection belongs to the page it was made on, not to the next query.
    expect(state.checkedIds).toEqual([]);
  });

  it('empties both the controls and the query when reset', async () => {
    vi.mocked(api.historyQuery).mockResolvedValue(page(['1'], 1));
    const narrowed = { ...EMPTY_HISTORY_FILTER, connId: 'c9', search: 'session' };
    useHistoryStore.setState({ filter: narrowed, applied: narrowed });

    useHistoryStore.getState().resetFilter();
    await vi.waitFor(() => expect(lastQuery().connId).toBeNull());
    const state = useHistoryStore.getState();
    expect(state.filter).toEqual(EMPTY_HISTORY_FILTER);
    expect(state.applied).toEqual(EMPTY_HISTORY_FILTER);
  });

  it('drops a slow reply once a newer query has been asked for', async () => {
    const slow = deferred<OperationPage>();
    const fast = deferred<OperationPage>();
    vi.mocked(api.historyQuery).mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);

    const first = useHistoryStore.getState().reload();
    useHistoryStore.getState().patchFilter({ search: 'session' });
    useHistoryStore.getState().applyFilter();
    fast.resolve(page(['newer']));
    await vi.waitFor(() => expect(useHistoryStore.getState().rows.map((row) => row.id)).toEqual(['newer']));
    slow.resolve(page(['older'], 900));
    await first;

    const state = useHistoryStore.getState();
    expect(state.rows.map((row) => row.id)).toEqual(['newer']);
    expect(state.total).toBe(1);
  });

  it('prunes a ticked row that no longer matches the query', async () => {
    vi.mocked(api.historyQuery).mockResolvedValue(page(['kept', 'gone']));
    await useHistoryStore.getState().reload();
    useHistoryStore.setState({ checkedIds: ['kept', 'gone', 'elsewhere'] });

    vi.mocked(api.historyQuery).mockResolvedValue(page(['kept']));
    await useHistoryStore.getState().reload();

    expect(useHistoryStore.getState().checkedIds).toEqual(['kept']);
  });

  it('keeps the page when a query fails, and says why', async () => {
    vi.mocked(api.historyQuery).mockResolvedValue(page(['1']));
    await useHistoryStore.getState().reload();
    vi.mocked(api.historyQuery).mockRejectedValue(new Error('storage locked'));
    await useHistoryStore.getState().reload();

    const state = useHistoryStore.getState();
    expect(state.loading).toBe(false);
    expect(state.error).toBe('storage locked');
    expect(state.rows).toHaveLength(1);
  });

  it('clamps a page request to the pages the filter actually leaves', async () => {
    useHistoryStore.setState({ total: 130 });
    vi.mocked(api.historyQuery).mockResolvedValue(page(['a'], 130));

    useHistoryStore.getState().setPageIndex(9);
    await vi.waitFor(() => expect(lastQuery().offset).toBe(100));
    expect(useHistoryStore.getState().pageIndex).toBe(1);

    // Asking for the page already on view does not re-query.
    const calls = vi.mocked(api.historyQuery).mock.calls.length;
    useHistoryStore.getState().setPageIndex(1);
    expect(vi.mocked(api.historyQuery).mock.calls).toHaveLength(calls);
  });

  it('steps back a page when the delete empties the last one', async () => {
    useHistoryStore.setState({
      rows: [record('a'), record('b')],
      pageIndex: 1,
      total: 120,
    });
    vi.mocked(api.historyDelete).mockResolvedValue(2);
    vi.mocked(api.historyQuery).mockResolvedValue(page(['c'], 118));

    await useHistoryStore.getState().remove(['a', 'b']);

    expect(api.historyDelete).toHaveBeenCalledWith(['a', 'b']);
    expect(useHistoryStore.getState().pageIndex).toBe(0);
    expect(lastQuery().offset).toBe(0);
  });

  it('reports a failed delete without touching the grid', async () => {
    useHistoryStore.setState({ rows: [record('a')], checkedIds: ['a'] });
    vi.mocked(api.historyDelete).mockRejectedValue(new Error('locked'));

    await useHistoryStore.getState().remove(['a']);

    expect(useHistoryStore.getState().error).toBe('locked');
    expect(api.historyQuery).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().rows).toHaveLength(1);
  });

  it('ignores an empty selection', async () => {
    await useHistoryStore.getState().remove([]);
    expect(api.historyDelete).not.toHaveBeenCalled();
    expect(api.historyQuery).not.toHaveBeenCalled();
  });

  it('clears only the connection the grid is filtered to', async () => {
    useHistoryStore.setState({ applied: { ...EMPTY_HISTORY_FILTER, connId: 'c9' } });
    vi.mocked(api.historyClear).mockResolvedValue(3);
    vi.mocked(api.historyQuery).mockResolvedValue(page([]));

    await useHistoryStore.getState().clear();

    expect(api.historyClear).toHaveBeenCalledWith('c9');
    expect(useHistoryStore.getState().checkedIds).toEqual([]);
    expect(api.historyQuery).toHaveBeenCalledTimes(1);
  });

  it('refreshHistory is a best-effort reload', async () => {
    vi.mocked(api.historyQuery).mockResolvedValue(page([]));
    refreshHistory();
    await vi.waitFor(() => expect(api.historyQuery).toHaveBeenCalled());
  });
});
