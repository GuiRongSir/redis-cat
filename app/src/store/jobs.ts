import { create } from 'zustand';

import { pickedWindow, type TimeRange } from '../lib/history';
import { api, toIpcError } from '../lib/ipc';
import type {
  JobCounts,
  JobKind,
  JobNote,
  JobRecord,
  JobStart,
  JobStatus,
} from '../lib/types';
import { useTaskStore } from './tasks';

/**
 * The task centre's list: one record per piece of work the window started.
 *
 * The backend owns these rows — written when a job begins, closed out when it
 * can do no more — so the page reads them back instead of keeping its own
 * tally. Only the filter is the window's, and it is applied by the query.
 */

/** Rows one visit asks for. Older records stay in the table; the list is not
 *  an archive, and a page nobody scrolls should not cost a long read. */
export const JOBS_LIMIT = 200;

/** Rows the corner window keeps: the newest few, so it never grows into a page. */
export const RECENT_JOBS = 5;

/** Kinds the corner window leaves to their own strip. Exports and imports are
 *  watched in the corner like every other job; a dump restore stays on the
 *  strip that owns the file it is reading. */
const STRIP_KINDS: JobKind[] = ['restore'];

/** The moment this window opened. The corner is a watch on what is happening
 *  now, not a second archive: a record from an earlier session belongs in the
 *  task centre, where the whole list is. */
const SESSION_START = Date.now();

/** Least time between two progress writes for one row. The list is read about
 *  once a second, so a write per chunk would be spent on frames nobody sees. */
const PROGRESS_MS = 1000;

/**
 * Runs this window drives itself — a folder swept key by key, a batch renamed —
 * keyed by the row each one opened, to the strip that is painting it.
 *
 * These rows are the window's own work, not the backend's: the page lists them
 * from their first key, a stop on one has to reach the loop doing the work, and
 * the corner window leaves them to the strip so one run is not two rows.
 */
const driven = new Map<string, string>();

/** When each of those rows was last written, for the throttle above. */
const written = new Map<string, number>();

/** Stable empties: a selector handing back a fresh `[]` re-renders until React
 *  gives up. */
export const EMPTY_JOBS: JobRecord[] = [];
const NO_COUNTS: JobCounts = { running: 0, queued: 0, failed: 0 };

/**
 * What the list keeps in each dimension.
 *
 * `null` is "every one of them", which is what a fresh filter holds; an empty
 * list is "none of them", the state the select-all row's second click leaves
 * behind. The two are different answers — the first narrows nothing, the second
 * matches nothing — so the empty list cannot double as "no filter" here.
 *
 * Kinds, states and connections are the backend's to narrow. The title, the bar
 * and the two stamps are read off the merged list instead: a migration plan
 * stands here as a row the backend has never written, and its record is the
 * run it opened.
 */
export interface JobFilter {
  kinds: JobKind[] | null;
  statuses: JobStatus[] | null;
  conns: string[] | null;
  /** Text the title has to carry; empty keeps every title. */
  title: string;
  progress: ProgressBand[] | null;
  /** Window a row's start has to fall in. */
  started: JobRange;
  /** Bounds typed into that window's custom picker, in epoch milliseconds. */
  startedFrom: number | null;
  startedTo: number | null;
  /** Window a row's end has to fall in; a row still walking has none. */
  finished: JobRange;
  finishedFrom: number | null;
  finishedTo: number | null;
}

/** The windows this list offers: the history page's presets, and the pair typed
 *  into the custom picker under them — every time filter carries both. */
export type JobRange = TimeRange;

/** Where a row's bar stands — the three states the progress column draws: a
 *  dash, a meter, a tick. */
export type ProgressBand = 'none' | 'partial' | 'done';

export const PROGRESS_BANDS: ProgressBand[] = ['none', 'partial', 'done'];

/** The band the progress column draws for a row. */
export function progressBand(total: number, done: number): ProgressBand {
  if (total <= 0) {
    return 'none';
  }
  return done >= total ? 'done' : 'partial';
}

export const ALL_JOBS: JobFilter = {
  kinds: null,
  statuses: null,
  conns: null,
  title: '',
  progress: null,
  started: 'all',
  startedFrom: null,
  startedTo: null,
  finished: 'all',
  finishedFrom: null,
  finishedTo: null,
};

/** Whether the list is narrowed at all, which is what the trigger reports. A
 *  dimension that keeps nothing is still a choice the reader made. */
export function filterTouched(filter: JobFilter): number {
  const ticks = (list: readonly string[] | null) => (list === null ? 0 : Math.max(1, list.length));
  return (
    ticks(filter.kinds) +
    ticks(filter.statuses) +
    ticks(filter.conns) +
    ticks(filter.progress) +
    (filter.title.trim() ? 1 : 0) +
    (filter.started === 'all' ? 0 : 1) +
    (filter.finished === 'all' ? 0 : 1)
  );
}

/** A dimension that keeps nothing: no record can survive this filter. */
export function filterKeepsNothing(filter: JobFilter): boolean {
  return [filter.kinds, filter.statuses, filter.conns, filter.progress].some(
    (list) => list?.length === 0,
  );
}

/** A row as the client-side narrowings read it: a job record, or a plan
 *  standing in for the run it opened. */
export interface FilterableJob {
  kind: JobKind;
  status: JobStatus;
  conn: string;
  title: string;
  total: number;
  done: number;
  startedAt: number | null;
  finishedAt: number | null;
}

/** Whether a stamp falls inside a preset window or a typed pair. A row without
 *  one has nothing to place, so a narrowed window keeps it out. */
function inWindow(
  stamp: number | null,
  range: JobRange,
  from: number | null,
  to: number | null,
  now: number,
): boolean {
  const window = pickedWindow(range, from, to, now);
  if (window === null) {
    return true;
  }
  if (stamp === null) {
    return false;
  }
  const after = window.from === null || stamp >= window.from;
  const before = window.to === null || stamp < window.to;
  return after && before;
}

/** Whether a row survives the filter: the backend's three dimensions first,
 *  then the four the page reads off the list it already holds. */
export function jobKeeps(filter: JobFilter, row: FilterableJob, now = Date.now()): boolean {
  if (filter.kinds !== null && !filter.kinds.includes(row.kind)) {
    return false;
  }
  if (filter.statuses !== null && !filter.statuses.includes(row.status)) {
    return false;
  }
  if (filter.conns !== null && !filter.conns.includes(row.conn)) {
    return false;
  }
  const needle = filter.title.trim().toLowerCase();
  if (needle && !row.title.toLowerCase().includes(needle)) {
    return false;
  }
  if (filter.progress !== null && !filter.progress.includes(progressBand(row.total, row.done))) {
    return false;
  }
  return (
    inWindow(row.startedAt, filter.started, filter.startedFrom, filter.startedTo, now) &&
    inWindow(row.finishedAt, filter.finished, filter.finishedFrom, filter.finishedTo, now)
  );
}

interface JobsState {
  /** Newest first, as the backend ordered them. */
  rows: JobRecord[];
  /** The newest few rows, read on the corner window's own request: the page's
   *  filter must never narrow what the window reports. */
  recent: JobRecord[];
  /** Running, waiting and ended-badly, for the head's figures. */
  counts: JobCounts;
  loading: boolean;
  error: string | null;
  filter: JobFilter;
  /** Read the list again. `quiet` leaves the toolbar's spinner alone, which is
   *  what a poll while something runs wants. */
  reload: (quiet?: boolean) => Promise<void>;
  /** Read the corner window's few rows. A failed read leaves the ones it shows
   *  alone: a window that says nothing is better than one that blanks out. */
  refreshRecent: () => Promise<void>;
  setFilter: (patch: Partial<JobFilter>) => void;
  resetFilter: () => void;
  /**
   * List a run this window drives itself from its first key. `taskId` is the
   * strip already painting it, so the corner window can leave its row alone.
   */
  open: (start: JobStart, taskId: string | null) => Promise<string>;
  /** Ask one job to stop; it settles at its next boundary. */
  cancel: (id: string) => Promise<void>;
  /** Drop a settled row from the list, and from the page with it. */
  dismiss: (id: string) => Promise<void>;
  /** Write the account of a run this window drove itself, then read both lists
   *  back so the row appears where the backend's own jobs do. */
  note: (entry: JobNote) => Promise<void>;
}

/** Requests are answered in whichever order the backend likes; a reply that a
 *  newer one has overtaken is dropped rather than painted. */
let sequenced = 0;
let recentSequenced = 0;

export const useJobsStore = create<JobsState>((set, get) => ({
  rows: EMPTY_JOBS,
  recent: EMPTY_JOBS,
  counts: NO_COUNTS,
  loading: false,
  error: null,
  filter: ALL_JOBS,

  reload: async (quiet = false) => {
    const ticket = ++sequenced;
    const { filter } = get();
    if (!quiet) {
      set({ loading: true, error: null });
    }
    try {
      const [rows, counts] = await Promise.all([
        // No query asks the backend for nothing, so a filter that keeps nothing
        // answers without a read that would only be dropped again.
        filterKeepsNothing(filter)
          ? EMPTY_JOBS
          : api.jobList({
              kinds: filter.kinds ?? [],
              statuses: filter.statuses ?? [],
              conns: filter.conns ?? [],
              limit: JOBS_LIMIT,
              offset: 0,
            }),
        api.jobCounts(),
      ]);
      if (ticket !== sequenced) {
        return;
      }
      set({ rows, counts, loading: false, error: null });
    } catch (cause) {
      if (ticket !== sequenced) {
        return;
      }
      // The last known list stays on screen, dimmed by its error.
      set({ loading: false, error: toIpcError(cause).message });
    }
  },

  refreshRecent: async () => {
    const ticket = ++recentSequenced;
    try {
      // A few spare rows, because the strip-owned kinds are dropped below, and
      // as many again as this window's own runs are standing in for.
      const rows = await api.jobList({
        kinds: [],
        statuses: [],
        conns: [],
        limit: RECENT_JOBS + STRIP_KINDS.length + driven.size,
        offset: 0,
      });
      if (ticket !== recentSequenced) {
        return;
      }
      set({
        recent: rows
          .filter(
            (row) =>
              !STRIP_KINDS.includes(row.kind) &&
              row.startedAt >= SESSION_START &&
              // The strip is the one row for this run, and it is the one with
              // the stop; the row is the task centre's copy of it.
              !driven.has(row.id),
          )
          .slice(0, RECENT_JOBS),
      });
    } catch {
      // Nothing to paint: the corner keeps the rows it already had.
    }
  },

  setFilter: (patch) => {
    set((state) => ({ filter: { ...state.filter, ...patch } }));
    void get().reload();
  },

  resetFilter: () => {
    set({ filter: ALL_JOBS });
    void get().reload();
  },

  open: async (start, taskId) => {
    const id = await api.jobOpen(start);
    // Registered before either list is read back: the strip is already painting
    // this run, and a row read in between would paint it a second time.
    if (taskId) {
      driven.set(id, taskId);
    }
    await Promise.all([get().reload(true), get().refreshRecent()]);
    return id;
  },

  cancel: async (id) => {
    // A row this window opened stands for a run the backend holds no registry
    // for: the ask goes to the loop that is doing the work.
    const taskId = driven.get(id);
    if (taskId) {
      useTaskStore.getState().cancel(taskId);
      return;
    }
    await api.jobCancel(id);
    // The row is not settled yet — the work stops at the next boundary — so the
    // list is left as it is and the poll paints the change when it lands.
  },

  dismiss: async (id) => {
    await api.jobDismiss(id);
    // The corner window drops it at the same moment: waiting for its next poll
    // would leave a row the operator just cleared on screen.
    set((state) => ({
      rows: state.rows.filter((row) => row.id !== id),
      recent: state.recent.filter((row) => row.id !== id),
    }));
    void get().reload(true);
  },

  note: async (entry) => {
    await api.jobNote(entry);
    // Filed over the row it opened, the run is the list's to report from here:
    // the corner window takes its row back in place of the strip about to go.
    if (entry.id) {
      driven.delete(entry.id);
      written.delete(entry.id);
    }
    // Both readers take it at once: the page shows the row, and the corner
    // window needs it in time to give up its own strip row for the same run.
    await Promise.all([get().reload(true), get().refreshRecent()]);
  },
}));

/**
 * File the account of a run this window drove itself, and let the corner strip
 * go with it: once the list holds the run, the strip would be the same work on
 * screen a second time. A run that could not be filed keeps its strip, which is
 * where its result is still readable.
 */
export async function fileRun(
  entry: JobNote,
  taskId: string | null,
  opened: string | null = null,
): Promise<void> {
  await useJobsStore.getState().note({ ...entry, id: opened });
  if (taskId) {
    useTaskStore.getState().dismiss(taskId);
  }
}

/**
 * List a run this window drives itself from its first key, so the task centre
 * holds it while it works instead of learning of it once it is over. A run that
 * cannot be listed is not a run that cannot work: it keeps reporting in the
 * strip, which is where it reported before there were rows.
 */
export async function openRun(start: JobStart, taskId: string | null): Promise<string | null> {
  try {
    return await useJobsStore.getState().open(start, taskId);
  } catch {
    return null;
  }
}

/**
 * Where such a run has got to, called once per chunk. Writes keep to the pace
 * the list is read at; the first call of a run always goes out, which is what
 * makes a new row leave zero the moment work starts.
 */
export function stepRun(id: string | null, done: number, affected: number, total: number): void {
  if (!id) {
    return;
  }
  const now = Date.now();
  if (now - (written.get(id) ?? 0) < PROGRESS_MS) {
    return;
  }
  written.set(id, now);
  // Never awaited, and its failure ignored: a frame of the meter lost is not
  // the run's business.
  void api.jobProgress(id, done, affected, total).catch(() => {});
}

/** Anything in the list still able to move, which is what a poll waits for. */
export function jobsMoving(rows: JobRecord[]): boolean {
  return rows.some((row) => row.status === 'running' || row.status === 'queued');
}
