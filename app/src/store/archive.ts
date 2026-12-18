import { create } from 'zustand';

import { api } from '../lib/ipc';
import { keyArchiveName } from '../lib/archive';
import type {
  ArchiveFormat,
  ArchiveProgressEvent,
  ArchiveSettledEvent,
  ImportPlan,
  ImportPolicy,
  ImportTtlMode,
  KeyExportRequest,
  MigrationMode,
  RdbRestorePlan,
} from '../lib/types';
import { useJobsStore } from './jobs';
import { useKeyspaceStore } from './keyspace';

/** Finished jobs one connection may keep on screen before the oldest one goes. */
export const KEEP_JOBS = 6;

/// A stable empty list: a selector that handed back a fresh `[]` on every call
/// would re-render the panel reading it until React gave up.
export const EMPTY_JOBS: ArchiveJob[] = [];

/** One export, import or dump restore as the UI holds it, from start to its
 *  final report. */
export interface ArchiveJob {
  id: string;
  /** `restore` is a dump file written back: the same strip, its own label. */
  kind: 'export' | 'import' | 'restore';
  connectionId: string;
  db: number;
  /** Path as the native panel showed it, or the file an import was read from. */
  path: string;
  total: number;
  done: number;
  /** Keys written (export) or restored (import, restore). */
  affected: number;
  /** Name the job is on, from the newest progress event. */
  current: string;
  running: boolean;
  settled: ArchiveSettledEvent | null;
  /**
   * Import only: where the restore wrote, when that is another connection than
   * the one listing the job. The archive's file names no instance, so a job
   * that crosses servers has to say which one it landed on.
   */
  target: { connectionId: string; db: number } | null;
  /** Import only: re-read the browsed rows once the restore settles. */
  reloadAfter?: boolean;
}

/** Where an import writes, and which panel lists it while it runs. */
export interface ImportScope {
  /** Connection and database the restore writes into. */
  connectionId: string;
  db: number;
  /** Connection whose panel lists the job; the browsing one, when it differs. */
  listedUnder?: string;
}

/** A TTL decision for an import: keep the archive's, strip it, or fix a value. */
export interface ImportTtl {
  mode: ImportTtlMode;
  ms: number | null;
}

export interface ExportInput {
  connectionId: string;
  db: number;
  keys: string[];
  format: ArchiveFormat;
  /** Folder or filter the selection came from; names the file after it. */
  label: string;
  /** Connection the keys were read from, when the caller knows its name. */
  connectionName?: string;
  /** Label of the file-type filter, in the interface's language. */
  filterLabel: string;
  /** Where the dialog settled the file; omitted, the native panel asks. */
  path?: string | null;
}

interface ArchiveState {
  /** Jobs per connection, oldest first. */
  byConn: Record<string, ArchiveJob[]>;
  /**
   * Writes the selection out. Resolves to the job that started, or null when
   * the save panel was dismissed; a rejected call carries on to the caller.
   */
  startExport: (input: ExportInput) => Promise<string | null>;
  /** Reads a file and reports what restoring it would do. Null = panel dismissed. */
  planImport: (
    connectionId: string,
    db: number,
    filterLabel: string,
  ) => Promise<ImportPlan | null>;
  /**
   * Sets the records one plan staged restoring. The caller hands back the
   * connection and database it asked the plan about — the plan itself names
   * neither — and the panel to list the job under.
   */
  runImport: (
    plan: ImportPlan,
    policy: ImportPolicy,
    scope: ImportScope,
    ttl: ImportTtl,
    reloadAfter: boolean,
    continueOnError: boolean,
  ) => Promise<string>;
  /**
   * Writes a dump file back, as the plan staged it. The file names its own
   * databases, so the job is listed under the destination and refreshes
   * whichever database the panel is showing. `mode` decides whether each key
   * crosses as its payload or is rebuilt from its elements. `flush` empties each
   * database the file writes into before its first key lands, so the file alone
   * decides what the destination keeps.
   */
  restoreDump: (
    plan: RdbRestorePlan,
    connectionId: string,
    policy: ImportPolicy,
    mode: MigrationMode,
    flush: boolean,
  ) => Promise<string>;
  applyProgress: (event: ArchiveProgressEvent) => void;
  applySettled: (event: ArchiveSettledEvent) => void;
  /** Asks a running job to stop between two chunks. */
  cancel: (id: string) => Promise<void>;
  /** Drops a job from the list; a running one keeps working regardless. */
  dismiss: (id: string) => void;
  forget: (connectionId: string) => void;
}

export const useArchiveStore = create<ArchiveState>((set, get) => ({
  byConn: {},

  startExport: async (input) => {
    const request: KeyExportRequest = {
      id: input.connectionId,
      db: input.db,
      keys: input.keys,
      format: input.format,
      defaultName: keyArchiveName(
        input.label,
        input.db,
        Date.now(),
        input.format,
        input.connectionName,
      ),
      filterLabel: input.filterLabel,
      path: input.path ?? null,
      // The file only carries this in its envelope, so the interface that knows
      // which clock the person is reading is the one that stamps it.
      createdAt: new Date().toISOString(),
    };
    const started = await api.keyExportStart(request);
    if (!started) {
      return null;
    }
    set((state) => ({
      byConn: add(state.byConn, {
        id: started.job,
        kind: 'export',
        connectionId: input.connectionId,
        db: input.db,
        path: started.path,
        total: started.total,
        done: 0,
        affected: 0,
        current: '',
        running: true,
        settled: null,
        target: null,
      }),
    }));
    // The corner window reads the backend's job list. Ask for it now so the
    // card is there with the save panel's answer, not one poll later.
    void useJobsStore.getState().refreshRecent();
    return started.job;
  },

  planImport: (connectionId, db, filterLabel) =>
    api.keyImportPlan(connectionId, db, filterLabel),

  runImport: async (plan, policy, scope, ttl, reloadAfter, continueOnError) => {
    const listing = scope.listedUnder ?? scope.connectionId;
    const job: ArchiveJob = {
      id: plan.job,
      kind: 'import',
      connectionId: listing,
      db: scope.db,
      path: plan.path,
      total: plan.total,
      done: 0,
      affected: 0,
      current: '',
      running: true,
      settled: null,
      target:
        listing === scope.connectionId ? null : { connectionId: scope.connectionId, db: scope.db },
      reloadAfter,
    };
    // Staged records are handed over one time only, so the row appears before the
    // call goes out: a run that got refused must not look like it never happened.
    set((state) => ({ byConn: add(state.byConn, job) }));
    try {
      await api.keyImportRun(plan.job, policy, ttl.mode, ttl.ms, continueOnError);
      // The command registers the backend's job row before it returns, so ask
      // for the list now: the corner card appears with the first chunk, not
      // after the run has already finished.
      void useJobsStore.getState().refreshRecent();
    } catch (error) {
      set((state) => ({ byConn: remove(state.byConn, plan.job) }));
      throw error;
    }
    return plan.job;
  },

  restoreDump: async (plan, connectionId, policy, mode, flush) => {
    // The file names its own databases; the row only records the one the panel
    // is showing, so the browse view reopened after the run is the one the
    // person is looking at.
    const db = useKeyspaceStore.getState().conns[connectionId]?.activeDb ?? 0;
    const job: ArchiveJob = {
      id: plan.job,
      kind: 'restore',
      connectionId,
      db,
      path: plan.path,
      total: plan.keys,
      done: 0,
      affected: 0,
      current: '',
      running: true,
      settled: null,
      target: null,
      reloadAfter: true,
    };
    // The staged file is handed over one time only, so the row appears before
    // the call goes out: a run that got refused must not look like it never
    // happened.
    set((state) => ({ byConn: add(state.byConn, job) }));
    try {
      await api.rdbRestoreRun(plan.job, policy, mode, flush);
    } catch (error) {
      set((state) => ({ byConn: remove(state.byConn, plan.job) }));
      throw error;
    }
    return plan.job;
  },

  applyProgress: (event) =>
    set((state) => ({
      byConn: update(state.byConn, event.job, (job) => ({
        ...job,
        done: event.done,
        affected: event.affected,
        current: event.current,
      })),
    })),

  applySettled: (event) => {
    set((state) => ({
      byConn: update(state.byConn, event.job, (job) => ({
        ...job,
        running: false,
        done: event.done,
        affected: event.affected,
        current: '',
        settled: event,
      })),
    }));
    // A restore adds names the browsed index never saw. Some of them may have
    // landed before a cancel, so the browse view is re-read either way — the flat
    // list, every open tree level in place and the key counts — unless the
    // operator unchecked "reload after import" on the dialog.
    if (event.kind === 'import' && event.affected > 0) {
      const job = find(get().byConn, event.job);
      // The rows that changed are the target's, which is another connection's
      // panel when the archive crossed servers.
      const written = job?.target ?? job;
      if (job && written && job.reloadAfter !== false) {
        void useKeyspaceStore.getState().refreshAfterWrite(written.connectionId, written.db);
      }
    }
  },

  cancel: async (id) => {
    await api.archiveCancel(id);
  },

  dismiss: (id) => set((state) => ({ byConn: remove(state.byConn, id) })),

  forget: (connectionId) =>
    set((state) => {
      const { [connectionId]: _jobs, ...byConn } = state.byConn;
      return { byConn };
    }),
}));

function find(byConn: Record<string, ArchiveJob[]>, id: string): ArchiveJob | undefined {
  for (const jobs of Object.values(byConn)) {
    const hit = jobs.find((job) => job.id === id);
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

/** Append one job and keep its connection's list bounded to its newest tail. */
function add(
  byConn: Record<string, ArchiveJob[]>,
  job: ArchiveJob,
): Record<string, ArchiveJob[]> {
  const current = byConn[job.connectionId] ?? EMPTY_JOBS;
  return { ...byConn, [job.connectionId]: trim([...current, job], KEEP_JOBS) };
}

function update(
  byConn: Record<string, ArchiveJob[]>,
  id: string,
  change: (job: ArchiveJob) => ArchiveJob,
): Record<string, ArchiveJob[]> {
  const next: Record<string, ArchiveJob[]> = {};
  for (const [key, jobs] of Object.entries(byConn)) {
    next[key] = jobs.map((job) => (job.id === id ? change(job) : job));
  }
  return next;
}

function remove(byConn: Record<string, ArchiveJob[]>, id: string): Record<string, ArchiveJob[]> {
  const next: Record<string, ArchiveJob[]> = {};
  for (const [key, jobs] of Object.entries(byConn)) {
    const kept = jobs.filter((job) => job.id !== id);
    if (kept.length > 0) {
      next[key] = kept;
    }
  }
  return next;
}

/// Drop the oldest job that has finished, so a long stretch of exports cannot
/// bury the one still running. A list of nothing but running jobs keeps them all.
export function trim(jobs: ArchiveJob[], keep: number): ArchiveJob[] {
  if (jobs.length <= keep) {
    return jobs;
  }
  const oldest = jobs.find((job) => !job.running);
  return oldest ? jobs.filter((job) => job.id !== oldest.id) : jobs;
}
