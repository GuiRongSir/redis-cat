import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type { JobNote, JobRecord, JobStart } from '../lib/types';
import {
  ALL_JOBS,
  EMPTY_JOBS,
  JOBS_LIMIT,
  RECENT_JOBS,
  fileRun,
  filterKeepsNothing,
  filterTouched,
  jobKeeps,
  openRun,
  progressBand,
  stepRun,
  useJobsStore,
  type FilterableJob,
  type JobFilter,
} from './jobs';
import { useTaskStore } from './tasks';

vi.mock('../lib/ipc', () => ({
  api: {
    jobList: vi.fn(),
    jobCounts: vi.fn(),
    jobCancel: vi.fn(),
    jobDismiss: vi.fn(),
    jobOpen: vi.fn(),
    jobProgress: vi.fn(),
    jobNote: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

const listed = vi.mocked(api.jobList);

/** One row as the backend writes it, with only the fields a test cares about. A
 *  row has to have begun in this session to reach the corner window. */
function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    kind: 'delete',
    title: '',
    conn: 'conn-1',
    db: 0,
    targetConn: null,
    targetDb: null,
    status: 'running',
    total: 10,
    done: 2,
    affected: 2,
    failed: 0,
    bytes: 0,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    error: null,
    detail: null,
    conflicts: [],
    failures: [],
    failuresTruncated: false,
    resumable: false,
    ...overrides,
  };
}

beforeEach(() => {
  useJobsStore.setState({ rows: EMPTY_JOBS, recent: EMPTY_JOBS, filter: ALL_JOBS });
  useTaskStore.setState({ byConn: {} });
  listed.mockReset();
  vi.mocked(api.jobCounts).mockResolvedValue({ running: 0, queued: 0, failed: 0 });
  vi.mocked(api.jobDismiss).mockResolvedValue(true);
  vi.mocked(api.jobCancel).mockReset();
  vi.mocked(api.jobOpen).mockReset();
  vi.mocked(api.jobProgress).mockReset();
  vi.mocked(api.jobProgress).mockResolvedValue(undefined);
  vi.mocked(api.jobNote).mockResolvedValue('job-new');
});

describe('the list filter', () => {
  it('narrows nothing while every dimension keeps everything', async () => {
    expect(filterTouched(ALL_JOBS)).toBe(0);
    expect(filterKeepsNothing(ALL_JOBS)).toBe(false);
    listed.mockResolvedValue([job()]);

    await useJobsStore.getState().reload();

    expect(useJobsStore.getState().rows).toHaveLength(1);
  });

  it('reads an emptied dimension as keeping nothing, without a query', async () => {
    useJobsStore.setState({ filter: { ...ALL_JOBS, kinds: [] } });

    await useJobsStore.getState().reload();

    expect(useJobsStore.getState().rows).toEqual([]);
    expect(listed).not.toHaveBeenCalled();
    // The unticked list is still a choice the trigger reports.
    expect(filterTouched(useJobsStore.getState().filter)).toBe(1);
  });

  it('asks for a whole dimension as no narrowing at all', async () => {
    useJobsStore.setState({ filter: { ...ALL_JOBS, kinds: ['delete'] } });
    listed.mockResolvedValue([]);

    await useJobsStore.getState().reload();

    expect(listed).toHaveBeenCalledWith({
      kinds: ['delete'],
      statuses: [],
      conns: [],
      limit: JOBS_LIMIT,
      offset: 0,
    });
  });

  it('counts a typed title and a narrowed window as ticks', () => {
    expect(filterTouched({ ...ALL_JOBS, title: '   ' })).toBe(0);
    expect(filterTouched({ ...ALL_JOBS, title: 'node' })).toBe(1);
    expect(filterTouched({ ...ALL_JOBS, started: 'today' })).toBe(1);
    // A typed pair is one decision, whatever its two bounds say.
    expect(filterTouched({ ...ALL_JOBS, started: 'custom' })).toBe(1);
    expect(filterTouched({ ...ALL_JOBS, progress: ['done'], finished: 'week' })).toBe(2);
  });

  it('reads an emptied band and an emptied window as real answers', () => {
    expect(filterKeepsNothing({ ...ALL_JOBS, progress: [] })).toBe(true);
    expect(filterKeepsNothing({ ...ALL_JOBS, title: 'node', started: 'today' })).toBe(false);
  });
});

/** A row as the client-side dimensions read it: only the fields they touch. */
function line(overrides: Partial<FilterableJob> = {}): FilterableJob {
  return {
    kind: 'delete',
    status: 'running',
    conn: 'conn-1',
    title: 'Delete node test',
    total: 10,
    done: 2,
    startedAt: Date.now(),
    finishedAt: null,
    ...overrides,
  };
}

describe('the dimensions read off the rows already held', () => {
  it('matches a title on its letters, ignoring case and padding', () => {
    expect(jobKeeps({ ...ALL_JOBS, title: '  NODE ' }, line())).toBe(true);
    expect(jobKeeps({ ...ALL_JOBS, title: 'keys' }, line())).toBe(false);
    // An empty box narrows nothing, even over a row with no title at all.
    expect(jobKeeps({ ...ALL_JOBS, title: '  ' }, line({ title: '' }))).toBe(true);
  });

  it('reads a bar the way the progress column draws it', () => {
    expect(progressBand(0, 0)).toBe('none');
    expect(progressBand(10, 2)).toBe('partial');
    expect(progressBand(10, 10)).toBe('done');
    expect(jobKeeps({ ...ALL_JOBS, progress: ['done'] }, line({ done: 10 }))).toBe(true);
    expect(jobKeeps({ ...ALL_JOBS, progress: ['done'] }, line())).toBe(false);
  });

  it('places a start in its window, and leaves a row without one out', () => {
    const now = Date.now();
    const today: JobFilter = { ...ALL_JOBS, started: 'today' };
    expect(jobKeeps(today, line({ startedAt: now }), now)).toBe(true);
    expect(jobKeeps(today, line({ startedAt: now - 86_400_000 }), now)).toBe(false);
    // A plan that has not run has no start to place.
    expect(jobKeeps(today, line({ startedAt: null }), now)).toBe(false);
  });

  it('reads a typed pair of bounds as its own window', () => {
    const now = Date.now();
    const day = 86_400_000;
    const custom: JobFilter = { ...ALL_JOBS, started: 'custom', startedFrom: now - day };
    expect(jobKeeps(custom, line({ startedAt: now - 3_600_000 }), now)).toBe(true);
    expect(jobKeeps(custom, line({ startedAt: now - 2 * day }), now)).toBe(false);
    // Only one end typed: the other stays open, as the history page reads it.
    expect(jobKeeps(custom, line({ startedAt: now - 30 * day }), now)).toBe(false);
    // The typed second counts itself, and the window stops at the next one.
    const ended: JobFilter = { ...ALL_JOBS, finished: 'custom', finishedTo: now };
    expect(jobKeeps(ended, line({ finishedAt: now }), now)).toBe(true);
    expect(jobKeeps(ended, line({ finishedAt: now + 999 }), now)).toBe(true);
    expect(jobKeeps(ended, line({ finishedAt: now + 1_000 }), now)).toBe(false);
  });

  it('keeps a row still walking out of a narrowed end window', () => {
    const now = Date.now();
    const ended: JobFilter = { ...ALL_JOBS, finished: 'today' };
    expect(jobKeeps(ended, line({ finishedAt: now }), now)).toBe(true);
    expect(jobKeeps(ended, line(), now)).toBe(false);
    // The open end window keeps it: nothing is asked of a stamp that is absent.
    expect(jobKeeps(ALL_JOBS, line(), now)).toBe(true);
  });

  it('narrows by every dimension at once', () => {
    const now = Date.now();
    const filter: JobFilter = {
      ...ALL_JOBS,
      kinds: ['delete'],
      title: 'node',
      progress: ['partial'],
      started: 'today',
    };
    expect(jobKeeps(filter, line(), now)).toBe(true);
    expect(jobKeeps(filter, line({ kind: 'copy' }), now)).toBe(false);
  });
});

describe('the corner window rows', () => {
  it('keeps the newest few, watching exports and imports in the corner', async () => {
    listed.mockResolvedValue([
      job({ id: 'delete' }),
      job({ id: 'import', kind: 'import' }),
      job({ id: 'copy', kind: 'copy' }),
      job({ id: 'export', kind: 'export' }),
      job({ id: 'move', kind: 'move' }),
      job({ id: 'restore', kind: 'restore' }),
      job({ id: 'ttl', kind: 'ttl' }),
      job({ id: 'rename', kind: 'rename' }),
    ]);

    await useJobsStore.getState().refreshRecent();

    const ids = useJobsStore.getState().recent.map((row) => row.id);
    expect(ids).toEqual(['delete', 'import', 'copy', 'export', 'move']);
    expect(ids).toHaveLength(RECENT_JOBS);
  });

  it('leaves a record from an earlier session to the task centre', async () => {
    listed.mockResolvedValue([
      job({ id: 'today' }),
      job({ id: 'yesterday', startedAt: Date.now() - 86_400_000 }),
    ]);

    await useJobsStore.getState().refreshRecent();

    expect(useJobsStore.getState().recent.map((row) => row.id)).toEqual(['today']);
  });

  it('keeps the rows it already shows when the read fails', async () => {
    useJobsStore.setState({ recent: [job({ id: 'known' })] });
    listed.mockRejectedValue(new Error('storage is asleep'));

    await useJobsStore.getState().refreshRecent();

    expect(useJobsStore.getState().recent.map((row) => row.id)).toEqual(['known']);
  });

  it('drops a dismissed row from the window at once', async () => {
    useJobsStore.setState({ recent: [job({ id: 'gone' }), job({ id: 'kept' })] });
    listed.mockResolvedValue([]);

    await useJobsStore.getState().dismiss('gone');

    expect(useJobsStore.getState().recent.map((row) => row.id)).toEqual(['kept']);
  });
});

describe('a run this window drove itself', () => {
  it('files its account, then reads both lists back', async () => {
    listed.mockResolvedValue([job({ id: 'swept', title: 'Delete node test' })]);

    await useJobsStore.getState().note({
      kind: 'delete',
      title: 'Delete node test',
      detail: 'test*',
      conn: 'conn-1',
      db: 0,
      total: 3,
      done: 3,
      affected: 3,
      status: 'succeeded',
      startedAt: Date.now(),
      finishedAt: Date.now(),
      error: null,
    });

    expect(api.jobNote).toHaveBeenCalledTimes(1);
    // Once for the page, once for the corner window.
    expect(listed).toHaveBeenCalledTimes(2);
    expect(useJobsStore.getState().rows.map((row) => row.id)).toEqual(['swept']);
    expect(useJobsStore.getState().recent.map((row) => row.id)).toEqual(['swept']);
  });
});

/** The account a batch rename hands in once it can do no more. */
function renameNote(overrides: Partial<JobNote> = {}): JobNote {
  return {
    kind: 'rename',
    title: 'Rename 2 keys · redis-1 · db3',
    detail: null,
    conn: 'conn-1',
    db: 3,
    total: 2,
    done: 2,
    affected: 2,
    status: 'succeeded',
    startedAt: Date.now(),
    finishedAt: Date.now(),
    error: null,
    ...overrides,
  };
}

/** A rename still on the strip, which is where a filed run has to clear out of. */
function beginRename(): string {
  return useTaskStore.getState().begin({
    connectionId: 'conn-1',
    db: 3,
    kind: 'rename',
    label: 'rename',
    total: 2,
  });
}

/** A run handed to the backend to be listed before its first key goes out. */
function start(): JobStart {
  return {
    kind: 'rename',
    title: 'Rename 2 keys · redis-1 · db3',
    detail: null,
    conn: 'conn-1',
    db: 3,
    total: 2,
    startedAt: Date.now(),
  };
}

describe('a run listed from its first key', () => {
  it('puts the row in the list and leaves it out of the corner window', async () => {
    const row = job({ id: 'listed-1', kind: 'rename', total: 2, done: 0 });
    vi.mocked(api.jobOpen).mockResolvedValue('listed-1');
    listed.mockResolvedValue([row]);

    const opened = await openRun(start(), beginRename());

    expect(opened).toBe('listed-1');
    expect(api.jobOpen).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rename' }));
    expect(useJobsStore.getState().rows.map((entry) => entry.id)).toEqual(['listed-1']);
    // The strip is already painting this run, and it is the row with the stop.
    expect(useJobsStore.getState().recent).toEqual([]);
  });

  it('sends a stop on that row to the strip that is running it', async () => {
    vi.mocked(api.jobOpen).mockResolvedValue('listed-2');
    listed.mockResolvedValue([]);
    await openRun(start(), beginRename());

    await useJobsStore.getState().cancel('listed-2');

    expect(api.jobCancel).not.toHaveBeenCalled();
    expect(useTaskStore.getState().byConn['conn-1']?.[0]?.stopping).toBe(true);
  });

  it('writes its progress at the pace the list is read, not per chunk', async () => {
    vi.mocked(api.jobOpen).mockResolvedValue('listed-3');
    listed.mockResolvedValue([]);
    const opened = await openRun(start(), null);

    stepRun(opened, 1, 1, 2);
    stepRun(opened, 2, 2, 2);

    expect(api.jobProgress).toHaveBeenCalledTimes(1);
    expect(api.jobProgress).toHaveBeenCalledWith('listed-3', 1, 1, 2);
  });

  it('files the account over the row it opened, then gives it to the corner', async () => {
    const row = job({ id: 'listed-4', kind: 'rename', status: 'succeeded', done: 2 });
    vi.mocked(api.jobOpen).mockResolvedValue('listed-4');
    listed.mockResolvedValue([row]);
    const taskId = beginRename();

    const opened = await openRun(start(), taskId);
    await fileRun(renameNote(), taskId, opened);

    expect(api.jobNote).toHaveBeenCalledWith(expect.objectContaining({ id: 'listed-4' }));
    // The row is the run now, so the strip has nothing left to report.
    expect(useTaskStore.getState().byConn['conn-1']).toBeUndefined();
    expect(useJobsStore.getState().recent.map((entry) => entry.id)).toEqual(['listed-4']);
  });

  it('keeps the run on the strip when its row cannot be written', async () => {
    vi.mocked(api.jobOpen).mockRejectedValue(new Error('storage is asleep'));

    const opened = await openRun(start(), beginRename());

    // Nothing was listed, and nothing was dropped: the run still works.
    expect(opened).toBeNull();
    expect(useTaskStore.getState().byConn['conn-1']).toHaveLength(1);
    expect(listed).not.toHaveBeenCalled();
  });
});

describe('filing a run the window drove itself', () => {
  it('writes the account, then lets the strip go', async () => {
    const taskId = beginRename();
    listed.mockResolvedValue([job({ id: 'filed', kind: 'rename' })]);

    await fileRun(renameNote(), taskId);

    expect(api.jobNote).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rename', conn: 'conn-1', db: 3, status: 'succeeded' }),
    );
    // The list holds the run, so the strip would be the same work a second time.
    expect(useTaskStore.getState().byConn['conn-1']).toBeUndefined();
    expect(useJobsStore.getState().rows.map((row) => row.id)).toEqual(['filed']);
  });

  it('keeps the strip when the account cannot be filed', async () => {
    const taskId = beginRename();
    vi.mocked(api.jobNote).mockRejectedValue(new Error('storage is asleep'));

    await expect(fileRun(renameNote(), taskId)).rejects.toThrow('storage is asleep');

    // Nothing was read back and nothing was dropped: the strip is still the
    // only place the result can be read.
    expect(useTaskStore.getState().byConn['conn-1']).toHaveLength(1);
    expect(listed).not.toHaveBeenCalled();
  });
});
