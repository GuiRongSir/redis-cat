import { create } from 'zustand';

/**
 * Bulk key writes that outlive the window that asked for them.
 *
 * A confirmation closes the moment it is accepted; the run then reports here,
 * in a strip that never covers the browser, and can be stopped between two
 * chunks. Keeping the tally outside the dialog is what lets a delete of a
 * million keys be something the window survives.
 */
export interface BulkTask {
  id: string;
  connectionId: string;
  db: number;
  kind: 'delete' | 'rename';
  /** When it began, so the corner window can order it among the backend's own
   *  records instead of stacking every local run on top. */
  startedAt: number;
  /** When it could do no more; `null` while it still runs. */
  finishedAt: number | null;
  /** What the run is doing, already translated when it started. */
  label: string;
  total: number;
  done: number;
  affected: number;
  running: boolean;
  /** The operator asked it to stop; it stops at the next chunk boundary. */
  stopping: boolean;
  /** Targets a rename could not take because the name was already there. */
  conflicts: string[];
  /**
   * The operator asked for the result alone. The row still appears and still
   * answers a stop, but it paints no tally: steps land nowhere and the result
   * is stated once, when the run settles.
   */
  quiet: boolean;
  error: string | null;
}

/** What a chunked writer reports into, and where it reads its stop from. */
export interface TaskRun {
  /** True once the operator asked this run to stop. */
  stopped(): boolean;
  /**
   * Records how far the run has got and gives the frame back. A writer calls
   * this once per chunk: awaiting it is what lets the meter paint and the stop
   * button answer while the loop is still working.
   */
  step(done: number, affected: number): Promise<void>;
}

/** A writer that reports nowhere, for a run too short to be worth a strip. */
export const NO_TASK: TaskRun = {
  stopped: () => false,
  step: async () => {},
};

/**
 * The reporter a quiet run writes through: the stop still answers, and each
 * step still gives the frame back so the button stays pressable, but no tally
 * is painted. A run with nothing to watch still needs its row on screen.
 */
export function unmeteredRun(task: TaskRun): TaskRun {
  return {
    stopped: () => task.stopped(),
    step: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    },
  };
}

/** Finished rows one connection keeps on screen before the oldest goes. */
export const KEEP_TASKS = 4;

/** Least time between two painted steps: a repaint per chunk would spend the
 *  frame on numbers nobody can read at that speed. */
const PAINT_MS = 120;

/// A stable empty list: a selector that allocated on every call would re-render
/// the strip until React gave up.
export const EMPTY_TASKS: BulkTask[] = [];

/** What a run leaves behind once it can do no more. */
export interface TaskOutcome {
  /** Keys finished, authoritative: a throttled last step must not read as a
   *  run that stopped short. Left out when a failure lost the count. */
  done?: number;
  /** Keys actually changed. */
  affected: number;
  error?: string | null;
  /** Targets a rename skipped because the name was taken. */
  conflicts?: string[];
}

interface TaskState {
  byConn: Record<string, BulkTask[]>;
  begin: (input: {
    connectionId: string;
    db: number;
    kind: BulkTask['kind'];
    label: string;
    total: number;
    quiet?: boolean;
  }) => string;
  /** The reporter for a task that was just begun. */
  run: (id: string) => TaskRun;
  /** The run can do no more: how many keys it changed, and why it failed. */
  settle: (id: string, outcome: TaskOutcome) => void;
  cancel: (id: string) => void;
  dismiss: (id: string) => void;
  forget: (connectionId: string) => void;
}

// Stop requests and the last painted step live outside the store, so a running
// loop reads them without re-subscribing.
const runs = new Map<string, { stopped: boolean; paintedAt: number }>();
let serial = 0;

export const useTaskStore = create<TaskState>((set) => ({
  byConn: {},
  begin: (input) => {
    const id = `task-${++serial}`;
    runs.set(id, { stopped: false, paintedAt: 0 });
    const task: BulkTask = {
      id,
      ...input,
      startedAt: Date.now(),
      finishedAt: null,
      quiet: input.quiet ?? false,
      done: 0,
      affected: 0,
      running: true,
      stopping: false,
      conflicts: [],
      error: null,
    };
    set((state) => ({ byConn: add(state.byConn, task) }));
    return id;
  },
  run: (id) => ({
    stopped: () => runs.get(id)?.stopped ?? true,
    step: async (done, affected) => {
      // Yield first: this await is the frame the meter paints in.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const run = runs.get(id);
      if (!run) {
        return;
      }
      const now = Date.now();
      if (now - run.paintedAt < PAINT_MS) {
        return;
      }
      run.paintedAt = now;
      set((state) => ({ byConn: patch(state.byConn, id, { done, affected }) }));
    },
  }),
  settle: (id, outcome) => {
    runs.delete(id);
    set((state) => ({
      byConn: patch(state.byConn, id, {
        running: false,
        stopping: false,
        finishedAt: Date.now(),
        ...(outcome.done === undefined ? {} : { done: outcome.done }),
        affected: outcome.affected,
        error: outcome.error ?? null,
        conflicts: outcome.conflicts ?? [],
      }),
    }));
  },
  cancel: (id) => {
    const run = runs.get(id);
    if (run) {
      run.stopped = true;
    }
    set((state) => ({ byConn: patch(state.byConn, id, { stopping: true }) }));
  },
  dismiss: (id) => set((state) => ({ byConn: remove(state.byConn, id) })),
  forget: (connectionId) =>
    set((state) => {
      // Closing the connection is a stop: a walk that cannot write cannot keep
      // working, and its row would report to a panel that is gone.
      for (const task of state.byConn[connectionId] ?? []) {
        const run = runs.get(task.id);
        if (run) {
          run.stopped = true;
        }
      }
      const { [connectionId]: _tasks, ...byConn } = state.byConn;
      return { byConn };
    }),
}));

/** Append one task and keep its connection's list bounded to its newest tail. */
function add(
  byConn: Record<string, BulkTask[]>,
  task: BulkTask,
): Record<string, BulkTask[]> {
  const current = byConn[task.connectionId] ?? EMPTY_TASKS;
  const next = [...current, task];
  // A finished row is what makes room: dropping a running one would hide work
  // that is still going.
  while (next.length > KEEP_TASKS) {
    const oldest = next.findIndex((item) => !item.running);
    if (oldest < 0) {
      break;
    }
    next.splice(oldest, 1);
  }
  return { ...byConn, [task.connectionId]: next };
}

function patch(
  byConn: Record<string, BulkTask[]>,
  id: string,
  change: Partial<BulkTask>,
): Record<string, BulkTask[]> {
  const next: Record<string, BulkTask[]> = {};
  for (const [key, tasks] of Object.entries(byConn)) {
    next[key] = tasks.map((task) => (task.id === id ? { ...task, ...change } : task));
  }
  return next;
}

function remove(byConn: Record<string, BulkTask[]>, id: string): Record<string, BulkTask[]> {
  const next: Record<string, BulkTask[]> = {};
  for (const [key, tasks] of Object.entries(byConn)) {
    const kept = tasks.filter((task) => task.id !== id);
    if (kept.length > 0) {
      next[key] = kept;
    }
  }
  return next;
}