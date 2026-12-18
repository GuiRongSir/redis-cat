import {
  AlertTriangle,
  ArrowRight,
  Ban,
  Check,
  ChevronLeft,
  ClipboardCheck,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  FolderOpen,
  Inbox,
  ListChecks,
  Loader2,
  MoveRight,
  PackageOpen,
  PencilLine,
  Play,
  Plus,
  RotateCw,
  RotateCcw,
  Search,
  Timer,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Input } from 'antd';
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import { baseName, exportFileName, taskSheetRows, tasksJson } from '../../lib/export';
import { formatBytes } from '../../lib/format';
import { formatShortTime, formatTimestamp } from '../../lib/history';
import { api, toIpcError } from '../../lib/ipc';
import {
  JOB_TONE,
  RUN_TONE,
  endLabel,
  formatDuration,
  migratePercent,
  migrateRunMarkdown,
  splitConflicts,
  type TaskTone,
} from '../../lib/migrate';
import type {
  ConnectionProfile,
  JobKind,
  JobRecord,
  JobStatus,
  MigrateRun,
  MigrateTask,
  MigrateTaskView,
  RunStatus,
} from '../../lib/types';
import { useConnectionStore } from '../../store/connections';
import { filterTouched, jobKeeps, jobsMoving, useJobsStore } from '../../store/jobs';
import { EMPTY_RUNS, useMigrateStore } from '../../store/migrate';
import { useToastStore } from '../../store/toast';
import { CollectionTable, type TableColumn } from '../CollectionTable';
import { FilterMenu, MenuItem } from '../FilterMenu';
import { ModulePage } from '../ModulePage';
import { TaskDetail, TaskDialog, useLiveEnds } from '../MigrateTask';
import { TaskFilter } from '../TaskFilter';
import { Badge, Button, IconButton, Modal, Select } from '../ui';
import { PageJump } from '../PageJump';

const KIND_ICONS: Record<JobKind, LucideIcon> = {
  delete: Trash2,
  ttl: Timer,
  copy: Copy,
  move: MoveRight,
  rename: PencilLine,
  export: Download,
  import: Upload,
  restore: PackageOpen,
  migrate: ArrowRight,
};

/** How a walk's own state reads as a job's: one record, one name per state. */
const RUN_STATUS: Record<RunStatus, JobStatus> = {
  running: 'running',
  done: 'succeeded',
  partial: 'partial',
  cancelled: 'cancelled',
  stopped: 'cancelled',
  error: 'failed',
};

/** One line of the list, whichever record it came from. */
interface TaskRow {
  /** The plan's id when the row is a plan, the job's id otherwise. */
  id: string;
  kind: JobKind;
  status: JobStatus;
  tone: TaskTone;
  /** The state already worded, because a plan and a job name it differently. */
  label: string;
  title: string;
  plan: MigrateTaskView | null;
  job: JobRecord | null;
  /** The connection the row reads its colour from. */
  conn: string;
  from: string;
  to: string | null;
  total: number;
  done: number;
  startedAt: number | null;
  finishedAt: number | null;
}

function settled(status: JobStatus): boolean {
  return status !== 'running' && status !== 'queued' && status !== 'paused';
}

/** A row's identity, fixed so the grid does not rebuild on every poll. */
const rowId = (row: TaskRow) => row.id;

/** Rows one page of the list shows. The store hands over the recent ones only,
 *  so a page is a cut through what the window already holds, not a fetch. */
const PAGE_SIZES = [50, 100, 200];

/**
 * Everything the window has run, one record a row.
 *
 * A job record is written when a job begins and closed out when it can do no
 * more, so the list is the backend's own account rather than a copy kept on
 * screen. A migration plan is the same kind of thing — a name, an execution, a
 * progress, and the record it leaves — so it stands in the same list as one
 * row: the plan before it runs, and its single run once it has. The two are
 * merged by run id, because a plan's run *is* a job, and the plan is what the
 * reader named. Clicking a row opens whatever it came from: a plan opens its
 * rules and its one record, any other job its own figures.
 */
export function TaskCenter() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const profiles = useConnectionStore((state) => state.profiles);

  const jobs = useJobsStore((state) => state.rows);
  const counts = useJobsStore((state) => state.counts);
  const loading = useJobsStore((state) => state.loading);
  const error = useJobsStore((state) => state.error);
  const filter = useJobsStore((state) => state.filter);
  const reload = useJobsStore((state) => state.reload);
  const setFilter = useJobsStore((state) => state.setFilter);
  const resetFilter = useJobsStore((state) => state.resetFilter);

  const tasks = useMigrateStore((state) => state.tasks);
  const offers = useMigrateStore((state) => state.offers);
  const refreshTasks = useMigrateStore((state) => state.refreshTasks);
  const refreshOffers = useMigrateStore((state) => state.refreshOffers);
  const deleteTask = useMigrateStore((state) => state.deleteTask);
  const liveEnds = useLiveEnds();
  const pushToast = useToastStore((state) => state.push);

  const [openJob, setOpenJob] = useState<string | null>(null);
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ base: MigrateTask | null } | null>(null);
  const [removing, setRemoving] = useState<MigrateTaskView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  // Deleting records is asked for in place, in the batch bar, the way the
  // operation log asks before it drops a run of rows.
  const [confirming, setConfirming] = useState(false);
  // Ticks are a place the reader enters, not a column they live with: the grid
  // only shows the column while this is on.
  const [bulk, setBulk] = useState(false);
  // The head's search is a local draft: typing cannot reload on every key, and
  // Enter is what asks the list for the matching titles.
  const [search, setSearch] = useState(filter.title);
  // One save panel at a time; a second click while one is open asks for nothing.
  const [exporting, setExporting] = useState(false);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The panel's title tab and the head's field edit the same filter, so either
  // one can move the other's text without asking the list twice.
  useEffect(() => {
    setSearch(filter.title);
  }, [filter.title]);

  useEffect(() => {
    void refreshTasks();
    void refreshOffers();
  }, [refreshTasks, refreshOffers]);

  const rows = useMemo<TaskRow[]>(() => {
    const nameOf = (id: string | null) =>
      profiles.find((profile) => profile.id === id)?.name ?? t('jobs.unknownConn');
    const all = t('migrate.allDbs');
    const out: TaskRow[] = [];
    const claimed = new Set<string>();
    const held = new Map(jobs.map((job) => [job.id, job]));

    for (const view of tasks) {
      const run = view.lastRun;
      const { task } = view;
      // A run's own row is written as it walks and its plan row is not, so the
      // live tally is read off the job while the two disagree.
      const live = run ? (held.get(run.id) ?? null) : null;
      const row: TaskRow = {
        id: task.id,
        kind: 'migrate',
        status: run ? RUN_STATUS[run.status] : 'queued',
        tone: run ? RUN_TONE[run.status] : 'muted',
        label: run ? t(`migrate.runStatus.${run.status}`) : t('jobs.pending'),
        title: task.name,
        plan: view,
        job: null,
        conn: task.sourceId,
        from: `${task.sourceName} · ${endLabel(task, 'source', all)}`,
        to: `${task.targetName} · ${endLabel(task, 'target', all)}`,
        total: live?.total ?? run?.total ?? 0,
        done: live?.done ?? run?.scanned ?? 0,
        startedAt: run?.startedAt ?? null,
        finishedAt: run?.finishedAt ?? null,
      };
      if (jobKeeps(filter, row)) {
        out.push(row);
        if (run) {
          // The run itself stands here, as part of its plan, so the bare job row
          // would be the same work twice. A plan the filter hides keeps its run
          // visible as a job, because the row is all that is left of it.
          claimed.add(run.id);
        }
      }
    }

    for (const job of jobs) {
      if (job.kind === 'migrate' && claimed.has(job.id)) {
        continue;
      }
      const row: TaskRow = {
        id: job.id,
        kind: job.kind,
        status: job.status,
        tone: JOB_TONE[job.status],
        label: t(`jobs.status.${job.status}`),
        title: job.title || job.detail || '—',
        plan: null,
        job,
        conn: job.conn,
        from: `${nameOf(job.conn)} · db${job.db}`,
        to: job.targetConn === null ? null : `${nameOf(job.targetConn)} · db${job.targetDb ?? 0}`,
        total: job.total,
        done: job.done,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
      };
      // The same four dimensions narrow a plain record as narrow a plan: the
      // backend answered only the three it owns.
      if (jobKeeps(filter, row)) {
        out.push(row);
      }
    }
    // Newest first, with the plans that have not run yet at the top: they are
    // the rows still waiting on the operator. A run's stamp is what places it.
    out.sort(
      (left, right) =>
        (right.startedAt ?? Number.MAX_SAFE_INTEGER) -
        (left.startedAt ?? Number.MAX_SAFE_INTEGER),
    );
    return out;
  }, [filter, jobs, profiles, t, tasks]);

  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(pageIndex, pageCount - 1);
  const pageStart = page * pageSize;
  const paged = rows.slice(pageStart, pageStart + pageSize);
  const first = rows.length === 0 ? 0 : pageStart + 1;
  const last = Math.min(rows.length, pageStart + pageSize);

  // A page can be left behind by its own rows: a record dismissed, or a filter
  // that now hides it, would strand the reader on a page that no longer exists.
  useEffect(() => {
    if (pageIndex > pageCount - 1) {
      setPageIndex(pageCount - 1);
    }
  }, [pageCount, pageIndex]);

  // A tick can outlive the row it named — a dismissed record, or a filter that
  // now hides it — so the set is kept to what the grid still shows.
  useEffect(() => {
    if (selected.length === 0) {
      return;
    }
    const live = new Set(rows.map((row) => row.id));
    const next = selected.filter((id) => live.has(id));
    if (next.length !== selected.length) {
      setSelected(next);
    }
  }, [rows, selected]);

  const picked = useMemo(
    () => rows.filter((row) => selected.includes(row.id)),
    [rows, selected],
  );

  // What a tick stands for. A plan has no record of its own to delete, so only
  // its run can be stopped, and only while that run walks.
  const stopTargets = picked.flatMap((row) => {
    const run = row.plan?.lastRun ?? null;
    if (row.plan) {
      return run && run.status === 'running' ? [run.id] : [];
    }
    return settled(row.status) ? [] : [row.id];
  });
  const dropTargets = picked.flatMap((row) => (row.job && settled(row.status) ? [row.id] : []));

  // A row's record is its own progress: nothing else has to be subscribed to
  // while one runs, as long as the page reads it back every second. A plan's
  // run is read off the plans beside the jobs, so both lists are refreshed.
  const moving = useMemo(() => jobsMoving(jobs), [jobs]);
  useEffect(() => {
    if (!moving) {
      return;
    }
    const timer = window.setInterval(() => {
      void reload(true);
      void refreshTasks();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [moving, reload, refreshTasks]);

  const job = jobs.find((row) => row.id === openJob) ?? null;
  const plan = tasks.find((entry) => entry.task.id === openTask) ?? null;
  const planRuns =
    useMigrateStore((state) => (openTask ? state.runs[openTask] : undefined)) ?? EMPTY_RUNS;
  useEffect(() => {
    if (openTask) {
      void useMigrateStore.getState().refreshRuns(openTask);
    }
  }, [openTask]);

  async function stopJob(id: string) {
    try {
      await useJobsStore.getState().cancel(id);
      pushToast('info', t('jobs.stopAsked'));
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
  }

  async function dropJob(id: string) {
    try {
      await useJobsStore.getState().dismiss(id);
      setOpenJob((current) => (current === id ? null : current));
      pushToast('success', t('jobs.dismissed'));
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
  }

  /** The row's own stop, asked once for every tick that can take one. */
  async function stopSelected() {
    if (batchBusy || stopTargets.length === 0) {
      return;
    }
    setBatchBusy(true);
    let failure: string | null = null;
    for (const id of stopTargets) {
      try {
        await useJobsStore.getState().cancel(id);
      } catch (cause) {
        failure = failure ?? toIpcError(cause).message;
      }
    }
    setBatchBusy(false);
    setSelected([]);
    setConfirming(false);
    pushToast(failure ? 'error' : 'info', failure ?? t('jobs.stopAsked'));
  }

  /** Deleting a record asks nothing of the run: it is already over. */
  async function dismissSelected() {
    if (batchBusy || dropTargets.length === 0) {
      return;
    }
    setBatchBusy(true);
    let failure: string | null = null;
    for (const id of dropTargets) {
      try {
        await useJobsStore.getState().dismiss(id);
        setOpenJob((current) => (current === id ? null : current));
      } catch (cause) {
        failure = failure ?? toIpcError(cause).message;
      }
    }
    setBatchBusy(false);
    setSelected([]);
    setConfirming(false);
    pushToast(failure ? 'error' : 'success', failure ?? t('jobs.dismissed'));
  }

  /**
   * Write the ticked rows out as a workbook or a document. Where they land is
   * the save panel's answer, never ours: the request carries a suggested name
   * and the content, and the path comes back from the system dialog. A panel
   * the user dismisses is not a failure, so it leaves without a word.
   */
  async function exportPicked(format: 'json' | 'xlsx') {
    if (picked.length === 0 || exporting) {
      return;
    }
    const labels = {
      header: [
        t('jobs.colKind'),
        t('jobs.colStatus'),
        t('jobs.colObjective'),
        t('jobs.fact.source'),
        t('jobs.fact.target'),
        t('jobs.colProgress'),
        t('jobs.colTime'),
        t('jobs.colEnd'),
      ],
      kind: (kind: string) => t(`jobs.kind.${kind}`),
    };
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx', 'tasks'),
              filterLabel: t('jobs.xlsxFilter'),
              sheetName: t('jobs.title'),
              headers: labels.header,
              rows: taskSheetRows(picked, labels),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'json', 'tasks'),
              filterLabel: t('jobs.jsonFilter'),
              text: tasksJson(picked),
            });
      if (saved) {
        pushToast('success', t('jobs.exported', { n: picked.length, name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  async function resumeJob(id: string) {
    try {
      await useMigrateStore.getState().resume(id, null);
      void reload(true);
      void refreshTasks();
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
  }

  /** Show a finished export where it landed, without opening its record first. */
  const revealExport = useCallback(
    async (path: string) => {
      try {
        await api.revealExport(path);
      } catch (cause) {
        const failure = toIpcError(cause);
        pushToast(
          'error',
          failure.code === 'notFound' ? t('jobs.fileMissing') : t('jobs.revealFailed'),
        );
      }
    },
    [pushToast, t],
  );

  async function confirmDelete() {
    if (!removing) {
      return;
    }
    setDeleteBusy(true);
    try {
      await deleteTask(removing.task.id);
      setRemoving(null);
      setOpenTask(null);
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setDeleteBusy(false);
    }
  }

  /** One run's whole record as a file; where it lands is the save panel's answer. */
  async function exportRun(task: MigrateTask, run: MigrateRun) {
    try {
      const text = migrateRunMarkdown(
        task,
        run,
        (key, vars) => String(t(key as never, vars as never)),
        locale,
      );
      const saved = await api.exportMarkdown({
        defaultName: exportFileName(run.startedAt || Date.now(), 'md', 'migration'),
        filterLabel: t('migrate.exportFilter', { name: task.name }),
        text,
      });
      if (saved) {
        pushToast('success', t('migrate.exported', { name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
  }

  /** A plan row opens the plan; every other row opens the job it came from. */
  function open(row: TaskRow) {
    if (row.plan) {
      setOpenJob(null);
      setOpenTask(row.plan.task.id);
      return;
    }
    setOpenTask(null);
    setOpenJob(row.id);
  }

  const columns = useMemo<TableColumn<TaskRow>[]>(
    () => [
      {
        id: 'kind',
        header: t('jobs.colKind'),
        size: 104,
        minSize: 88,
        sortValue: (row) => row.kind,
        render: (row) => <span className="hkind">{t(`jobs.kind.${row.kind}`)}</span>,
      },
      {
        id: 'status',
        header: t('jobs.colStatus'),
        size: 108,
        minSize: 92,
        sortValue: (row) => row.status,
        // The same pip the operation log reads by, with the state spelled out
        // beside it: the colour is the glance, the word is the answer.
        render: (row) => (
          <span className="hstatus">
            <span className={`hstat hstat--${row.tone}`} aria-hidden="true" />
            {row.label}
          </span>
        ),
      },
      {
        id: 'objective',
        header: t('jobs.colObjective'),
        minSize: 150,
        resizable: true,
        sortValue: (row) => row.title,
        render: (row) => (
          <span className="htext" title={row.title}>
            {row.title}
          </span>
        ),
      },
      {
        id: 'where',
        header: t('jobs.colWhere'),
        minSize: 190,
        resizable: true,
        sortValue: (row) => `${row.from} ${row.to ?? ''}`,
        render: (row) => (
          <span className="hconn">
            <span
              className="hconn__dot"
              style={
                {
                  '--conn-color':
                    profiles.find((entry) => entry.id === row.conn)?.color ?? null,
                } as CSSProperties
              }
              aria-hidden="true"
            />
            <span className="htext">{row.from}</span>
            {row.to === null ? null : (
              <>
                <ArrowRight size={10} aria-hidden="true" />
                <span className="htext htext--dim">{row.to}</span>
              </>
            )}
          </span>
        ),
      },
      {
        id: 'progress',
        header: t('jobs.colProgress'),
        size: 176,
        minSize: 132,
        sortValue: (row) => (row.total > 0 ? row.done / row.total : 0),
        render: (row) => {
          if (row.total <= 0) {
            return <span className="htext htext--dim">—</span>;
          }
          // A finished row has nothing left to watch, and a column of full bars
          // is noise: the tick says the same thing in less room.
          if (row.done >= row.total) {
            return (
              <span
                className="hprogress hprogress--done"
                title={`${row.done.toLocaleString()} / ${row.total.toLocaleString()}`}
              >
                <Check size={13} aria-hidden="true" />
              </span>
            );
          }
          const percent = migratePercent(row.done, row.total);
          const live = !settled(row.status);
          return (
            <span className={`hprogress${live ? ' hprogress--live' : ''}`}>
              <span
                className="batch-meter hprogress__meter"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={Math.max(row.total, row.done)}
                aria-valuenow={row.done}
              >
                <span style={{ width: `${percent}%` }} />
              </span>
              <span
                className="hprogress__value mono"
                title={`${row.done.toLocaleString()} / ${row.total.toLocaleString()}`}
              >
                {percent}%
              </span>
            </span>
          );
        },
      },
      {
        id: 'startedAt',
        header: t('jobs.colTime'),
        // Wide enough for the longer locale's stamp with its seconds and
        // meridiem: `11/19, 10:55:33 PM`.
        size: 172,
        minSize: 164,
        sortValue: (row) => row.startedAt ?? 0,
        render: (row) =>
          row.startedAt === null ? (
            <span className="htext htext--dim">—</span>
          ) : (
            formatShortTime(row.startedAt, locale)
          ),
      },
      {
        id: 'finishedAt',
        header: t('jobs.colEnd'),
        size: 172,
        minSize: 164,
        sortValue: (row) => row.finishedAt ?? 0,
        render: (row) =>
          row.finishedAt === null ? (
            <span className="htext htext--dim">—</span>
          ) : (
            formatShortTime(row.finishedAt, locale)
          ),
      },
    ],
    [locale, profiles, t],
  );

  const actions = useMemo(
    () => ({
      size: 72,
      render: (row: TaskRow) => {
        // A plan's own record is deleted with the plan; while its one run
        // walks, the run is what can be stopped.
        const run = row.plan?.lastRun ?? null;
        if (row.plan) {
          return run && run.status === 'running' ? (
            <IconButton
              className="ct__act"
              label={t('jobs.cancel')}
              onClick={() => void stopJob(run.id)}
            >
              <Ban size={12} aria-hidden="true" />
            </IconButton>
          ) : null;
        }
        // An export is the one finished run that left something behind; the
        // row hands that file back without opening the record.
        const file = row.job?.kind === 'export' ? row.job.detail : null;
        return (
          <>
            {settled(row.status) && file !== null ? (
              <IconButton
                className="ct__act"
                label={t('jobs.revealFile')}
                onClick={() => void revealExport(file)}
              >
                <FolderOpen size={12} aria-hidden="true" />
              </IconButton>
            ) : null}
            {settled(row.status) ? null : (
              <IconButton
                className="ct__act"
                label={t('jobs.cancel')}
                onClick={() => void stopJob(row.id)}
              >
                <Ban size={12} aria-hidden="true" />
              </IconButton>
            )}
            {settled(row.status) ? (
              <IconButton
                className="ct__act ct__act--danger"
                label={t('jobs.dismiss')}
                onClick={() => void dropJob(row.id)}
              >
                <Trash2 size={12} aria-hidden="true" />
              </IconButton>
            ) : null}
          </>
        );
      },
    }),
    [revealExport, t],
  );

  // A dimension that keeps nothing is still narrowed: the reader unticked the
  // whole list, and the empty grid behind it is their answer.
  const dirty = filterTouched(filter) > 0;

  /** The ticks as the grid reports them, with no question left over them. */
  function ticked(ids: string[]) {
    setSelected(ids);
    setConfirming(false);
  }

  function toggleBulk() {
    const next = !bulk;
    setBulk(next);
    if (!next) {
      // The ticks only mean anything while the column is there, so leaving
      // drops them rather than keeping a selection nobody can see.
      setSelected([]);
      setConfirming(false);
    }
  }

  const tools = (
    <>
      <TaskFilter
        filter={filter}
        conns={profiles.map((profile) => ({ id: profile.id, name: profile.name }))}
        onApply={(next) => setFilter(next)}
      />
      <label className="module__search">
        <Search size={13} aria-hidden="true" />
        <Input
          className="input"
          variant="borderless"
          type="text"
          value={search}
          placeholder={t('jobs.search')}
          aria-label={t('jobs.search')}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            // Enter asks for the matching titles; Escape empties the field and
            // the filter with it instead of closing the page behind the row.
            if (event.key === 'Enter') {
              event.preventDefault();
              setFilter({ title: search });
            } else if (event.key === 'Escape' && search) {
              event.preventDefault();
              setSearch('');
              setFilter({ title: '' });
            }
          }}
        />
      </label>
      <button
        type="button"
        className={`tool-btn${bulk ? ' tool-btn--on' : ''}`}
        aria-pressed={bulk}
        aria-label={t(bulk ? 'jobs.bulkExit' : 'jobs.bulkSelect')}
        data-tooltip={t(bulk ? 'jobs.bulkExit' : 'jobs.bulkSelect')}
        onClick={toggleBulk}
      >
        <ListChecks size={12} aria-hidden="true" />
        <span className="tool-btn__label">{t(bulk ? 'jobs.bulkExit' : 'jobs.bulkSelect')}</span>
      </button>
      <button
        type="button"
        className="module__ghost filter-reset"
        aria-label={t('jobs.resetFilter')}
        data-tooltip={t('jobs.resetFilter')}
        onClick={() => resetFilter()}
        disabled={!dirty}
      >
        <RotateCcw size={11} aria-hidden="true" />
        <span className="tool-btn__label">{t('jobs.resetFilter')}</span>
      </button>
      <IconButton label={t('jobs.refresh')} onClick={() => void reload()}>
        {loading ? (
          <Loader2 size={14} className="spin" aria-hidden="true" />
        ) : (
          <RotateCw size={14} aria-hidden="true" />
        )}
      </IconButton>
    </>
  );

  return (
    <ModulePage
      className="module--tasks"
      icon={<ClipboardCheck size={14} aria-hidden="true" />}
      title={t('jobs.title')}
      titleTools={
        <Button
          small
          className="module__title-action"
          icon={<Plus size={13} aria-hidden="true" />}
          aria-label={t('jobs.createTask')}
          title={t('jobs.createTask')}
          onClick={() => setCreating(true)}
        />
      }
      tools={tools}
    >
      {loading && rows.length === 0 ? (
        <div className="module__state">
          <Loader2 size={15} className="spin" aria-hidden="true" />
          <span>{t('common.loading')}</span>
        </div>
      ) : error && rows.length === 0 ? (
        <div className="module__state module__state--error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{t('jobs.loadFailed')}</span>
          <button type="button" className="link-button" onClick={() => void reload()}>
            {t('common.retry')}
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="module__empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">
            {dirty ? t('jobs.noMatch') : t('jobs.emptyRuns')}
          </p>
          {dirty ? null : <p className="module__empty-body">{t('jobs.emptyRunsBody')}</p>}
        </div>
      ) : (
        <div className="hgrid">
          {bulk ? (
            <div className="hbatch">
              <span className="hbatch__count">{t('jobs.selected', { n: selected.length })}</span>
              <button
                type="button"
                className="module__ghost"
                onClick={() => ticked([])}
                disabled={selected.length === 0}
              >
                <X size={11} aria-hidden="true" />
                {t('jobs.clearSelection')}
              </button>
              <button
                type="button"
                className="module__ghost"
                onClick={() => void stopSelected()}
                disabled={batchBusy || stopTargets.length === 0}
              >
                <Ban size={11} aria-hidden="true" />
                {t('jobs.stopSelected')}
              </button>
              {/* One action asking for two things in turn: the ticked rows and
                  the shape they should come out in. */}
              <FilterMenu
                label={t('jobs.export')}
                current={t('jobs.export')}
                icon={<Download size={11} />}
                triggerClassName="filter-btn--ghost"
                disabled={selected.length === 0 || exporting}
              >
                <MenuItem
                  selected={false}
                  icon={<FileSpreadsheet size={11} />}
                  onSelect={() => void exportPicked('xlsx')}
                >
                  {t('jobs.exportExcel')}
                </MenuItem>
                <MenuItem
                  selected={false}
                  icon={<FileJson size={11} />}
                  onSelect={() => void exportPicked('json')}
                >
                  {t('jobs.exportJson')}
                </MenuItem>
              </FilterMenu>
              {confirming ? (
                <span className="module__confirm">
                  <button
                    type="button"
                    className="module__danger"
                    onClick={() => {
                      setConfirming(false);
                      void dismissSelected();
                    }}
                  >
                    <Check size={12} aria-hidden="true" />
                    {t('jobs.dismissConfirm', { n: dropTargets.length })}
                  </button>
                  <button
                    type="button"
                    className="module__ghost"
                    onClick={() => setConfirming(false)}
                  >
                    {t('common.cancel')}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="module__ghost module__ghost--danger"
                  onClick={() => setConfirming(true)}
                  disabled={batchBusy || dropTargets.length === 0}
                >
                  <Trash2 size={11} aria-hidden="true" />
                  {t('jobs.dismissSelected')}
                </button>
              )}
            </div>
          ) : null}
          <CollectionTable
            rows={paged}
            columns={columns}
            getRowId={rowId}
            selectedId={openTask ?? openJob}
            onSelect={(id) => {
              const row = rows.find((entry) => entry.id === id);
              if (row) {
                open(row);
              }
            }}
            busy={loading}
            selection={bulk ? { checked: selected, onChange: ticked } : undefined}
            actions={actions}
          />
          <div className="hpager">
            <span className="hpager__count mono">
              {t('jobs.counts', { running: counts.running, failed: counts.failed })}
            </span>
            <span className="hpager__count mono">
              {t('jobs.range', { from: first, to: last, total: rows.length })}
            </span>
            <label className="hpager__size">
              {t('jobs.perPage')}
              <Select
                size="small"
                ariaLabel={t('jobs.perPage')}
                value={pageSize}
                options={PAGE_SIZES.map((size) => ({ value: size, label: String(size) }))}
                popupMatchSelectWidth={false}
                onChange={(value) => {
                  setPageSize(Number(value));
                  setPageIndex(0);
                }}
              />
            </label>
            <PageJump
              page={page + 1}
              pageCount={pageCount}
              onPage={(next) => setPageIndex(next - 1)}
              info={t('jobs.pageInfo', { page: page + 1, pages: pageCount })}
            />
            <IconButton
              label={t('value.firstPage')}
              disabled={pageIndex === 0}
              onClick={() => setPageIndex(0)}
            >
              <ChevronsLeft size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('jobs.prevPage')}
              disabled={pageIndex === 0}
              onClick={() => setPageIndex(pageIndex - 1)}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('jobs.nextPage')}
              disabled={pageIndex + 1 >= pageCount}
              onClick={() => setPageIndex(pageIndex + 1)}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('value.lastPage')}
              disabled={pageIndex + 1 >= pageCount}
              onClick={() => setPageIndex(pageCount - 1)}
            >
              <ChevronsRight size={14} aria-hidden="true" />
            </IconButton>
          </div>
        </div>
      )}

      <Modal
        open={job !== null}
        onClose={() => setOpenJob(null)}
        labelledBy="job-detail-title"
        className="modal--job"
      >
        <div className="modal__panel modal__panel--job">
          {job ? (
            <JobDetail
              job={job}
              profiles={profiles}
              resumeable={offers.some((offer) => offer.job === job.id)}
              onClose={() => setOpenJob(null)}
              onStop={() => void stopJob(job.id)}
              onDismiss={() => void dropJob(job.id)}
              onResume={() => void resumeJob(job.id)}
              onReveal={(path) => void revealExport(path)}
            />
          ) : null}
        </div>
      </Modal>

      <Modal
        open={plan !== null}
        onClose={() => setOpenTask(null)}
        labelledBy="plan-detail-title"
        className="modal--plan"
      >
        <div className="modal__panel modal__panel--plan">
          {plan ? (
            <TaskDetail
              key={plan.task.id}
              view={plan}
              runs={planRuns}
              offers={offers}
              liveEnds={liveEnds}
              spent={plan.lastRun !== null}
              onEdit={() => setEditing({ base: plan.task })}
              onDelete={() => setRemoving(plan)}
              onExport={(run) => void exportRun(plan.task, run)}
              onResume={(id) => void resumeJob(id)}
            />
          ) : null}
        </div>
      </Modal>

      <TaskTypes
        open={creating}
        onClose={() => setCreating(false)}
        onMigrate={() => {
          setCreating(false);
          setEditing({ base: null });
        }}
      />

      <TaskDialog
        open={editing !== null}
        base={editing?.base ?? null}
        liveEnds={liveEnds}
        onClose={() => setEditing(null)}
        onSaved={(saved) => {
          setEditing(null);
          setOpenJob(null);
          setOpenTask(saved.id);
        }}
      />

      <Modal
        open={removing !== null}
        onClose={() => {
          if (!deleteBusy) {
            setRemoving(null);
          }
        }}
        labelledBy="migrate-delete-title"
        className="migrate-delete"
        zIndex={1200}
      >
        <div className="modal__panel modal__panel--compact">
          <header className="modal__head">
            <div className="modal__head-row">
              <span className="modal__icon modal__icon--danger">
                <AlertTriangle size={16} aria-hidden="true" />
              </span>
              <div>
                <h2 className="modal__title" id="migrate-delete-title">
                  {t('migrate.deleteTitle')}
                </h2>
                <p className="modal__subtitle">
                  {removing
                    ? t('migrate.deleteBody', {
                        name: removing.task.name,
                        n: removing.runCount.toLocaleString(),
                      })
                    : null}
                </p>
              </div>
            </div>
          </header>
          <footer className="modal__foot">
            <div className="modal__foot-spacer" />
            <Button variant="ghost" disabled={deleteBusy} onClick={() => setRemoving(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              icon={<Trash2 size={13} aria-hidden="true" />}
              loading={deleteBusy}
              onClick={() => void confirmDelete()}
            >
              {t('migrate.delete')}
            </Button>
          </footer>
        </div>
      </Modal>
    </ModulePage>
  );
}

interface JobDetailProps {
  job: JobRecord;
  profiles: ConnectionProfile[];
  /** Whether the backend still holds a cursor a stopped walk could take up. */
  resumeable: boolean;
  onClose: () => void;
  onStop: () => void;
  onDismiss: () => void;
  onResume: () => void;
  /** Open the file a finished export wrote, or the folder it went to. */
  onReveal: (path: string) => void;
}

/** One job's whole record: the figures every kind has, then the ones it alone
 *  has — where a bulk write names no destination, a walk names its failures. */
function JobDetail({
  job,
  profiles,
  resumeable,
  onClose,
  onStop,
  onDismiss,
  onResume,
  onReveal,
}: JobDetailProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const Icon = KIND_ICONS[job.kind];
  const done = settled(job.status);
  const percent = migratePercent(job.done, job.total);
  const elapsed =
    job.finishedAt === null ? Date.now() - job.startedAt : job.finishedAt - job.startedAt;
  const { shown, hidden } = splitConflicts(job.conflicts);
  const source = profiles.find((profile) => profile.id === job.conn);
  const target = profiles.find((profile) => profile.id === job.targetConn);
  // An export's detail is the path it wrote to; no other kind leaves a file
  // behind, so the row and the block below are this kind's alone.
  const file = job.kind === 'export' ? job.detail : null;

  const facts: { label: string; value: string; mono?: boolean }[] = [
    {
      label: t('jobs.fact.source'),
      value: `${source?.name ?? t('jobs.unknownConn')} · db${job.db}`,
      mono: true,
    },
  ];
  if (job.targetConn !== null) {
    facts.push({
      label: t('jobs.fact.target'),
      value: `${target?.name ?? t('jobs.unknownConn')} · db${job.targetDb ?? 0}`,
      mono: true,
    });
  }
  facts.push(
    { label: t('jobs.fact.total'), value: job.total.toLocaleString(), mono: true },
    { label: t('jobs.fact.done'), value: job.done.toLocaleString(), mono: true },
    { label: t('jobs.fact.affected'), value: job.affected.toLocaleString(), mono: true },
  );
  if (job.failed > 0) {
    facts.push({ label: t('jobs.fact.failed'), value: job.failed.toLocaleString(), mono: true });
  }
  // A server-side copy carries nothing through this process, so a zero here is
  // "no payload crossed the wire", not "nothing moved".
  if (job.bytes > 0) {
    facts.push({ label: t('jobs.fact.bytes'), value: formatBytes(job.bytes), mono: true });
  }
  facts.push(
    { label: t('jobs.fact.started'), value: formatTimestamp(job.startedAt, locale), mono: true },
  );
  if (job.finishedAt !== null) {
    facts.push({
      label: t('jobs.fact.finished'),
      value: formatTimestamp(job.finishedAt, locale),
      mono: true,
    });
  }
  facts.push({ label: t('jobs.fact.duration'), value: formatDuration(elapsed), mono: true });

  return (
    <>
      <header className="modal__head">
        <div className="modal__head-row">
          <span className="modal__icon">
            <Icon size={16} aria-hidden="true" />
          </span>
          <div className="job-detail__title">
            <h2 className="modal__title" id="job-detail-title">
              {job.title || t(`jobs.kind.${job.kind}`)}
            </h2>
            <p className="modal__subtitle">
              {job.title ? `${t(`jobs.kind.${job.kind}`)} · ` : null}
              {file !== null
                ? baseName(file)
                : (job.detail ?? formatShortTime(job.startedAt, locale))}
            </p>
          </div>
          <Badge tone={JOB_TONE[job.status]}>{t(`jobs.status.${job.status}`)}</Badge>
        </div>
      </header>

      <div className="modal__body">
        {done ? null : (
          <div className="migrate-run__meter-row">
            <div
              className="batch-meter migrate-run__meter"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={Math.max(job.total, job.done)}
              aria-valuenow={job.done}
            >
              <span style={{ width: `${percent}%` }} />
            </div>
            <span className="migrate-run__percent mono">{percent}%</span>
          </div>
        )}

        <dl className="migrate-facts">
          {facts.map((fact) => (
            <div key={fact.label}>
              <dt>{fact.label}</dt>
              <dd className={fact.mono ? 'mono' : undefined}>{fact.value}</dd>
            </div>
          ))}
        </dl>

        {file !== null ? (
          <div className="job-detail__file">
            <span className="job-detail__file-label">{t('jobs.fact.savedTo')}</span>
            <span className="job-detail__file-path mono" title={file}>
              {file}
            </span>
            <IconButton
              className="ct__act"
              label={t('jobs.revealFile')}
              onClick={() => onReveal(file)}
            >
              <FolderOpen size={12} aria-hidden="true" />
            </IconButton>
          </div>
        ) : null}

        {job.error ? <p className="migrate-run__error">{job.error}</p> : null}

        {shown.length > 0 ? (
          <p className="migrate-run__conflicts mono">
            {t('jobs.fact.conflicts')} {shown.join(', ')}
            {hidden > 0 ? ` +${hidden}` : ''}
          </p>
        ) : null}

        {job.failures.length > 0 ? (
          <div className="migrate-run__failures">
            <p className="migrate-run__failures-head">
              {t('jobs.fact.failures', { n: job.failed.toLocaleString() })}
            </p>
            <ul>
              {job.failures.map((failure) => (
                <li key={failure.key}>
                  <span className="mono">{failure.key}</span>
                  <span>{failure.reason}</span>
                </li>
              ))}
            </ul>
            {job.failuresTruncated ? (
              <p className="migrate-run__more">{t('migrate.failuresTruncated', { n: 200 })}</p>
            ) : null}
          </div>
        ) : null}
      </div>

      <footer className="modal__foot">
        <div className="modal__foot-spacer" />
        {job.resumable && resumeable ? (
          <Button
            variant="secondary"
            icon={<Play size={12} aria-hidden="true" />}
            onClick={onResume}
          >
            {t('migrate.resume')}
          </Button>
        ) : null}
        {done ? null : (
          <Button variant="ghost" icon={<Ban size={12} aria-hidden="true" />} onClick={onStop}>
            {t('jobs.cancel')}
          </Button>
        )}
        {done ? (
          <Button
            variant="danger"
            icon={<Trash2 size={12} aria-hidden="true" />}
            onClick={onDismiss}
          >
            {t('jobs.dismiss')}
          </Button>
        ) : null}
        <Button variant="ghost" onClick={onClose}>
          {t('common.close')}
        </Button>
      </footer>
    </>
  );
}

interface TaskTypesProps {
  open: boolean;
  onClose: () => void;
  onMigrate: () => void;
}

/** The work the centre can start, a card a kind: what it is called, what it
 *  does, and the form behind it. Only the kinds that can be created are drawn. */
function TaskTypes({ open, onClose, onMigrate }: TaskTypesProps) {
  const { t } = useTranslation();
  return (
    <Modal open={open} onClose={onClose} labelledBy="task-types-title">
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <Plus size={16} aria-hidden="true" />
            </span>
            <h2 className="modal__title" id="task-types-title">
              {t('jobs.createTask')}
            </h2>
          </div>
        </header>
        <div className="modal__body">
          <div className="task-types">
            <button type="button" className="task-type" onClick={onMigrate}>
              <span className="task-type__head">
                <span className="task-type__icon">
                  <ArrowRight size={13} aria-hidden="true" />
                </span>
                <span className="task-type__name">{t('jobs.typeMigrate')}</span>
                <ChevronRight className="task-type__chev" size={13} aria-hidden="true" />
              </span>
              <span className="task-type__body">{t('jobs.typeMigrateBody')}</span>
            </button>
          </div>
        </div>
        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
