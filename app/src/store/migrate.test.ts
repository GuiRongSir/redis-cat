import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type {
  MigrateRun,
  MigrateTask,
  MigrateTaskView,
  MigrationProgressEvent,
  MigrationSettledEvent,
  StoppedMigration,
} from '../lib/types';
import { useMigrateStore } from './migrate';

vi.mock('../lib/ipc', () => ({
  api: {
    migrateTasks: vi.fn(),
    migrateRuns: vi.fn(),
    migrateTaskSave: vi.fn(),
    migrateTaskDelete: vi.fn(),
    migrateStart: vi.fn(),
    migrateResume: vi.fn(),
    migrateStopped: vi.fn(),
    migrateCancel: vi.fn(),
    migrateDiscard: vi.fn(),
  },
}));

const TASK_ID = 'task-1';

function task(changes: Partial<MigrateTask> = {}): MigrateTask {
  return {
    id: TASK_ID,
    name: 'orders',
    sourceId: 'src',
    sourceName: 'A',
    sourceDb: 0,
    targetId: 'dst',
    targetName: 'B',
    targetDb: 1,
    pattern: null,
    conflict: 'skip',
    mode: 'payload',
    keepTtl: true,
    keysPerSecond: 2000,
    verify: true,
    limit: null,
    allDbs: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...changes,
  };
}

function run(changes: Partial<MigrateRun> = {}): MigrateRun {
  return {
    id: 'walk-1',
    taskId: TASK_ID,
    status: 'running',
    startedAt: 1_700_000_100_000,
    finishedAt: null,
    total: 100,
    scanned: 0,
    moved: 0,
    skipped: 0,
    failed: 0,
    bytes: 0,
    cursor: 0,
    resumedFrom: null,
    error: null,
    conflicts: [],
    failures: [],
    failuresTruncated: false,
    ...changes,
  };
}

function view(changes: Partial<MigrateTaskView> = {}): MigrateTaskView {
  return { task: task(), lastRun: null, runCount: 0, ...changes };
}

function progress(changes: Partial<MigrationProgressEvent> = {}): MigrationProgressEvent {
  return {
    job: 'walk-1',
    taskId: TASK_ID,
    total: 100,
    scanned: 40,
    moved: 38,
    skipped: 1,
    failed: 1,
    bytes: 2048,
    current: 'user:40',
    done: false,
    cancelled: false,
    ...changes,
  };
}

function settled(changes: Partial<MigrationSettledEvent> = {}): MigrationSettledEvent {
  return {
    job: 'walk-1',
    taskId: TASK_ID,
    total: 100,
    scanned: 100,
    moved: 96,
    skipped: 3,
    failed: 1,
    bytes: 5120,
    conflicts: [],
    failures: [],
    failuresTruncated: false,
    done: true,
    cancelled: false,
    cursor: 0,
    resumable: false,
    error: null,
    ...changes,
  };
}

function offer(changes: Partial<StoppedMigration> = {}): StoppedMigration {
  return {
    job: 'walk-1',
    sourceId: 'src',
    sourceDb: 0,
    targetId: 'dst',
    targetDb: 1,
    pattern: null,
    conflict: 'skip',
    keepTtl: true,
    total: 100,
    cursor: 4096,
    ...changes,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.migrateTasks).mockResolvedValue([]);
  vi.mocked(api.migrateRuns).mockResolvedValue([]);
  vi.mocked(api.migrateStopped).mockResolvedValue([]);
  useMigrateStore.setState({ tasks: [], runs: {}, offers: [], live: {} });
});

describe('the saved tasks', () => {
  it('reads them back and keeps the last known list if the backend drops', async () => {
    vi.mocked(api.migrateTasks).mockResolvedValueOnce([view()]);
    await useMigrateStore.getState().refreshTasks();
    expect(useMigrateStore.getState().tasks).toHaveLength(1);

    vi.mocked(api.migrateTasks).mockRejectedValueOnce(new Error('gone'));
    await useMigrateStore.getState().refreshTasks();
    expect(useMigrateStore.getState().tasks).toHaveLength(1);
  });

  it('keeps each task history under its own id', async () => {
    vi.mocked(api.migrateRuns).mockResolvedValueOnce([run()]);
    await useMigrateStore.getState().refreshRuns(TASK_ID);
    expect(useMigrateStore.getState().runs[TASK_ID][0].id).toBe('walk-1');
    expect(useMigrateStore.getState().runs.other).toBeUndefined();
  });

  it('saves a task and re-reads the list the record lives in', async () => {
    vi.mocked(api.migrateTaskSave).mockResolvedValueOnce(task({ name: 'renamed' }));
    vi.mocked(api.migrateTasks).mockResolvedValueOnce([view({ task: task({ name: 'renamed' }) })]);
    const saved = await useMigrateStore.getState().saveTask(task({ name: 'renamed' }));
    expect(api.migrateTaskSave).toHaveBeenCalledWith(task({ name: 'renamed' }));
    expect(saved.name).toBe('renamed');
    expect(useMigrateStore.getState().tasks[0].task.name).toBe('renamed');
  });

  it('drops a deleted task and the runs it held without asking again', async () => {
    vi.mocked(api.migrateTaskDelete).mockResolvedValueOnce(true);
    useMigrateStore.setState({
      tasks: [view(), view({ task: task({ id: 'task-2' }) })],
      runs: { [TASK_ID]: [run()], other: [] },
    });
    await useMigrateStore.getState().deleteTask(TASK_ID);
    const state = useMigrateStore.getState();
    expect(state.tasks.map((entry) => entry.task.id)).toEqual(['task-2']);
    expect(state.runs[TASK_ID]).toBeUndefined();
    expect(state.runs.other).toEqual([]);
  });
});

describe('starting and resuming a run', () => {
  it('names the task and the estimate, then reads the run that was written down', async () => {
    vi.mocked(api.migrateStart).mockResolvedValueOnce({ job: 'walk-9', total: 250 });
    vi.mocked(api.migrateRuns).mockResolvedValueOnce([run({ id: 'walk-9', total: 250 })]);
    const job = await useMigrateStore.getState().start(TASK_ID, 250);
    expect(job).toBe('walk-9');
    expect(api.migrateStart).toHaveBeenCalledWith(TASK_ID, 250);
    expect(api.migrateRuns).toHaveBeenCalledWith(TASK_ID);
    expect(useMigrateStore.getState().runs[TASK_ID][0].id).toBe('walk-9');
  });

  it('takes up a stopped walk and withdraws the offer it came from', async () => {
    useMigrateStore.setState({ offers: [offer()] });
    vi.mocked(api.migrateResume).mockResolvedValueOnce({ job: 'walk-2', total: 100 });
    await useMigrateStore.getState().resume('walk-1', TASK_ID);
    expect(api.migrateResume).toHaveBeenCalledWith('walk-1');
    expect(useMigrateStore.getState().offers).toHaveLength(0);
    expect(api.migrateRuns).toHaveBeenCalledWith(TASK_ID);
  });

  it('asks the backend to stop or to withdraw, and follows what it says', async () => {
    vi.mocked(api.migrateDiscard).mockResolvedValueOnce(true);
    useMigrateStore.setState({ offers: [offer({ job: 'walk-3' })] });
    await useMigrateStore.getState().cancel('walk-3');
    expect(api.migrateCancel).toHaveBeenCalledWith('walk-3');
    await useMigrateStore.getState().discard('walk-3');
    expect(useMigrateStore.getState().offers).toHaveLength(0);
  });
});

describe('reporting as it walks', () => {
  it('keeps live figures by job, so a second task is left alone', () => {
    useMigrateStore.getState().applyProgress(progress());
    useMigrateStore.getState().applyProgress(progress({ job: 'walk-2', scanned: 5 }));
    const state = useMigrateStore.getState();
    expect(state.live['walk-1'].scanned).toBe(40);
    expect(state.live['walk-1'].current).toBe('user:40');
    expect(state.live['walk-2'].scanned).toBe(5);
  });

  it('clears the current key once the keyspace has run out', () => {
    useMigrateStore.getState().applyProgress(progress({ done: true, current: 'user:99' }));
    expect(useMigrateStore.getState().live['walk-1'].current).toBe('');
  });

  it('drops the live row and re-reads the record it became', () => {
    useMigrateStore.getState().applyProgress(progress());
    useMigrateStore.getState().applySettled(settled());
    const state = useMigrateStore.getState();
    expect(state.live['walk-1']).toBeUndefined();
    expect(api.migrateRuns).toHaveBeenCalledWith(TASK_ID);
    expect(api.migrateTasks).toHaveBeenCalled();
    expect(api.migrateStopped).toHaveBeenCalled();
  });

  it('still re-reads the offers for a walk no task claims', () => {
    useMigrateStore.getState().applySettled(settled({ job: 'loose', taskId: null }));
    expect(api.migrateRuns).not.toHaveBeenCalled();
    expect(api.migrateStopped).toHaveBeenCalled();
  });
});
