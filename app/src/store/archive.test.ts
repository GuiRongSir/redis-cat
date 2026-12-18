import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type { ArchiveSettledEvent, ImportPlan } from '../lib/types';
import {
  KEEP_JOBS,
  EMPTY_JOBS,
  trim,
  useArchiveStore,
  type ArchiveJob,
} from './archive';

vi.mock('../lib/ipc', () => ({
  api: {
    keyExportStart: vi.fn(),
    keyImportPlan: vi.fn(),
    keyImportRun: vi.fn(),
    archiveCancel: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

const mockReload = vi.fn();

vi.mock('./keyspace', () => ({
  useKeyspaceStore: { getState: () => ({ refreshAfterWrite: mockReload }) },
}));

const jobs = (id: string) => useArchiveStore.getState().byConn[id] ?? EMPTY_JOBS;
const one = (id: string): ArchiveJob => jobs(id)[0]!;

function job(changes: Partial<ArchiveJob> = {}): ArchiveJob {
  return {
    id: 'job-1',
    kind: 'export',
    connectionId: 'a',
    db: 0,
    path: '/tmp/keys.json',
    total: 10,
    done: 0,
    affected: 0,
    current: '',
    running: true,
    settled: null,
    target: null,
    ...changes,
  };
}

function plan(changes: Partial<ImportPlan> = {}): ImportPlan {
  return {
    job: 'job-9',
    path: '/tmp/k.csv',
    format: 'csv',
    strategy: 'restore',
    total: 12,
    existing: 0,
    source: null,
    skipped: [],
    ...changes,
  };
}

function settled(changes: Partial<ArchiveSettledEvent> = {}): ArchiveSettledEvent {
  return {
    job: 'job-1',
    kind: 'export',
    done: 10,
    total: 10,
    affected: 10,
    conflicts: [],
    refusals: [],
    stopped: false,
    cancelled: false,
    path: '/tmp/keys.json',
    error: null,
    ...changes,
  };
}

describe('archive store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useArchiveStore.setState({ byConn: {} });
  });

  it('registers the job a save panel agreed to', async () => {
    vi.mocked(api.keyExportStart).mockResolvedValue({
      job: 'job-1',
      total: 4,
      path: '/tmp/rediscat-keys-db2-user-2026-10-27.json',
    });

    const id = await useArchiveStore
      .getState()
      .startExport({
        connectionId: 'a',
        db: 2,
        keys: ['user:1', 'user:2'],
        format: 'json',
        label: 'user',
        connectionName: 'Local',
        filterLabel: 'JSON',
      });

    expect(id).toBe('job-1');
    const started = one('a');
    expect(started.kind).toBe('export');
    expect(started.running).toBe(true);
    expect(started.total).toBe(4);
    // The request carries names only, and a file named after its database.
    const request = vi.mocked(api.keyExportStart).mock.calls[0]![0];
    expect(request.defaultName).toContain('db2-Local-user-');
    expect(request.keys).toEqual(['user:1', 'user:2']);
  });

  it('registers nothing when the panel is dismissed', async () => {
    vi.mocked(api.keyExportStart).mockResolvedValue(null);
    const id = await useArchiveStore
      .getState()
      .startExport({
        connectionId: 'a',
        db: 0,
        keys: ['k'],
        format: 'csv',
        label: '',
        filterLabel: 'CSV',
      });
    expect(id).toBeNull();
    expect(jobs('a')).toHaveLength(0);
  });

  it('lists an import under the connection its plan was asked about', async () => {
    vi.mocked(api.keyImportRun).mockResolvedValue(12);

    await useArchiveStore
      .getState()
      .runImport(
        plan({ existing: 3 }),
        'skip',
        { connectionId: 'b', db: 5 },
        { mode: 'keep', ms: null },
        true,
        true,
      );

    expect(api.keyImportRun).toHaveBeenCalledWith('job-9', 'skip', 'keep', null, true);
    expect(one('b')).toMatchObject({ id: 'job-9', kind: 'import', db: 5, total: 12, running: true });
  });

  it('lists a cross-server import where it was asked from and reloads where it wrote', () => {
    vi.mocked(api.keyImportRun).mockResolvedValue(12);
    useArchiveStore.setState({ byConn: {} });

    return useArchiveStore
      .getState()
      .runImport(
        plan(),
        'replace',
        { connectionId: 'b', db: 5, listedUnder: 'a' },
        { mode: 'keep', ms: null },
        true,
        true,
      )
      .then((id) => {
        expect(id).toBe('job-9');
        expect(one('a')).toMatchObject({
          kind: 'import',
          connectionId: 'a',
          db: 5,
          target: { connectionId: 'b', db: 5 },
        });

        useArchiveStore.getState().applySettled(settled({ kind: 'import', job: 'job-9' }));
        expect(mockReload).toHaveBeenCalledWith('b', 5);
      });
  });

  it('refuses to leave a refused import on screen', async () => {
    vi.mocked(api.keyImportRun).mockRejectedValue(new Error('choose the file again'));

    await expect(
      useArchiveStore
        .getState()
        .runImport(
          plan({ total: 1 }),
          'replace',
          { connectionId: 'b', db: 0 },
          { mode: 'custom', ms: 60_000 },
          false,
          true,
        ),
    ).rejects.toThrow('choose the file again');
    expect(jobs('b')).toHaveLength(0);
  });

  it('follows progress and then settles the job', () => {
    useArchiveStore.setState({ byConn: { a: [job()] } });

    useArchiveStore.getState().applyProgress({ job: 'job-1', done: 6, total: 10, affected: 5, current: 'user:6' });
    expect(one('a')).toMatchObject({ done: 6, affected: 5, current: 'user:6', running: true });

    useArchiveStore.getState().applySettled(settled({ conflicts: ['user:7'] }));
    const settledJob = one('a');
    expect(settledJob.running).toBe(false);
    expect(settledJob.settled?.conflicts).toEqual(['user:7']);
  });

  it('ignores events for a job it never saw', () => {
    useArchiveStore.setState({ byConn: { a: [job()] } });
    useArchiveStore.getState().applyProgress({ job: 'ghost', done: 1, total: 2, affected: 1, current: 'k' });
    expect(one('a').done).toBe(0);
  });

  it('re-reads the browse view only when an import actually restored something', () => {
    useArchiveStore.setState({ byConn: { a: [job({ kind: 'import', connectionId: 'a', db: 3 })] } });

    useArchiveStore.getState().applySettled(settled({ kind: 'import' }));
    expect(mockReload).toHaveBeenCalledWith('a', 3);

    mockReload.mockClear();
    useArchiveStore.getState().applySettled(settled({ kind: 'export' }));
    expect(mockReload).not.toHaveBeenCalled();

    mockReload.mockClear();
    useArchiveStore.setState({ byConn: { a: [job({ kind: 'import', id: 'job-1' })] } });
    useArchiveStore
      .getState()
      .applySettled(settled({ kind: 'import', affected: 0, done: 4 }));
    expect(mockReload).not.toHaveBeenCalled();
  });

  it('keeps a running job while dropping the oldest finished one', () => {
    const crowd = Array.from({ length: KEEP_JOBS + 1 }, (_, index) =>
      job({ id: `job-${index}`, running: index === KEEP_JOBS }),
    );
    expect(trim(crowd, KEEP_JOBS).map((item) => item.id)).toEqual([
      'job-1',
      'job-2',
      'job-3',
      'job-4',
      'job-5',
      'job-6',
    ]);
  });

  it('drops a job from the list and every job of a closed connection', () => {
    useArchiveStore.setState({ byConn: { a: [job(), job({ id: 'job-2' })], b: [job({ id: 'job-3' })] } });

    useArchiveStore.getState().dismiss('job-2');
    expect(jobs('a').map((item) => item.id)).toEqual(['job-1']);

    useArchiveStore.getState().forget('a');
    expect(useArchiveStore.getState().byConn).toEqual({ b: jobs('b') });
  });

  it('asks the backend to stop a job', async () => {
    vi.mocked(api.archiveCancel).mockResolvedValue(true);
    await useArchiveStore.getState().cancel('job-1');
    expect(api.archiveCancel).toHaveBeenCalledWith('job-1');
  });
});
