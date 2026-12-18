import { create } from 'zustand';

import { api } from '../lib/ipc';
import type {
  MigrateRun,
  MigrateTask,
  MigrateTaskView,
  MigrationProgressEvent,
  MigrationSettledEvent,
  StoppedMigration,
} from '../lib/types';

/**
 * The migration page's state: the saved tasks, the runs each one has made, and
 * the walks in flight.
 *
 * The tasks and their runs are the backend's — read back after every change so
 * what the page shows is the record, not a copy of it. Only the figures of a
 * walk still going live here, because they are the one thing no row can hold
 * until it settles.
 */

/** What a walk in flight has said so far, keyed by its job id. */
export interface LiveWalk {
  total: number;
  scanned: number;
  moved: number;
  skipped: number;
  failed: number;
  bytes: number;
  current: string;
  done: boolean;
}

/** Stable empties: a selector handing back a fresh `[]` re-renders until React gives up. */
export const EMPTY_TASKS: MigrateTaskView[] = [];
export const EMPTY_RUNS: MigrateRun[] = [];
export const EMPTY_OFFERS: StoppedMigration[] = [];

interface MigrateState {
  tasks: MigrateTaskView[];
  /** Runs per task id, newest first, as the store has them. */
  runs: Record<string, MigrateRun[]>;
  /** Stopped walks the backend still holds a cursor for. */
  offers: StoppedMigration[];
  live: Record<string, LiveWalk>;
  refreshTasks: () => Promise<void>;
  refreshRuns: (taskId: string) => Promise<void>;
  saveTask: (task: MigrateTask) => Promise<MigrateTask>;
  deleteTask: (id: string) => Promise<void>;
  start: (taskId: string, expectedKeys: number) => Promise<string>;
  /** Take a stopped walk up again. The task is named when the caller still
   *  knows it, so that task's run history can be re-read; the task centre only
   *  holds the run's own id and passes null. */
  resume: (job: string, taskId: string | null) => Promise<string>;
  applyProgress: (event: MigrationProgressEvent) => void;
  applySettled: (event: MigrationSettledEvent) => void;
  cancel: (job: string) => Promise<void>;
  discard: (job: string) => Promise<void>;
  refreshOffers: () => Promise<void>;
}

export const useMigrateStore = create<MigrateState>((set, get) => ({
  tasks: EMPTY_TASKS,
  runs: {},
  offers: EMPTY_OFFERS,
  live: {},

  refreshTasks: async () => {
    try {
      set({ tasks: await api.migrateTasks() });
    } catch {
      // A dropped backend leaves the last known tasks on screen.
    }
  },

  refreshRuns: async (taskId) => {
    try {
      const runs = await api.migrateRuns(taskId);
      set((state) => ({ runs: { ...state.runs, [taskId]: runs } }));
    } catch {
      // Same: the last known history is better than an empty one.
    }
  },

  saveTask: async (task) => {
    const saved = await api.migrateTaskSave(task);
    await get().refreshTasks();
    return saved;
  },

  deleteTask: async (id) => {
    await api.migrateTaskDelete(id);
    set((state) => {
      const runs = { ...state.runs };
      delete runs[id];
      return {
        tasks: state.tasks.filter((entry) => entry.task.id !== id),
        runs,
      };
    });
  },

  start: async (taskId, expectedKeys) => {
    const started = await api.migrateStart(taskId, expectedKeys);
    // The run was written down before the walk began, so the record is read
    // back rather than guessed at: the row already says it is running.
    await Promise.all([get().refreshRuns(taskId), get().refreshTasks()]);
    return started.job;
  },

  resume: async (job, taskId) => {
    const started = await api.migrateResume(job);
    // The offer went with the resume — the backend will not hand it out twice.
    set((state) => ({ offers: state.offers.filter((entry) => entry.job !== job) }));
    await get().refreshTasks();
    if (taskId) {
      await get().refreshRuns(taskId);
    }
    return started.job;
  },

  applyProgress: (event) =>
    set((state) => ({
      live: {
        ...state.live,
        [event.job]: {
          total: event.total,
          scanned: event.scanned,
          moved: event.moved,
          skipped: event.skipped,
          failed: event.failed,
          bytes: event.bytes,
          current: event.done ? '' : event.current,
          done: event.done,
        },
      },
    })),

  applySettled: (event) => {
    set((state) => {
      const live = { ...state.live };
      delete live[event.job];
      return { live };
    });
    if (event.taskId) {
      void get().refreshRuns(event.taskId);
      void get().refreshTasks();
    }
    // A walk that stopped partway became an offer the moment it settled, and one
    // that finished withdrew the offer it had — either way the list is re-read.
    void get().refreshOffers();
  },

  cancel: async (job) => {
    await api.migrateCancel(job);
  },

  discard: async (job) => {
    await api.migrateDiscard(job);
    set((state) => ({ offers: state.offers.filter((offer) => offer.job !== job) }));
  },

  refreshOffers: async () => {
    try {
      set({ offers: await api.migrateStopped() });
    } catch {
      // A dropped backend leaves the last known offers on screen.
    }
  },
}));
