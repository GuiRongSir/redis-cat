import {
  ArrowRight,
  Ban,
  ClipboardCheck,
  Copy,
  Download,
  FolderOpen,
  Loader2,
  MoveRight,
  PackageOpen,
  Pencil,
  PencilLine,
  Timer,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatShortTime } from '../lib/history';
import { api, toIpcError } from '../lib/ipc';
import { JOB_TONE, migratePercent } from '../lib/migrate';
import type { JobKind, JobRecord } from '../lib/types';
import { useConnectionStore } from '../store/connections';
import { useJobsStore } from '../store/jobs';
import { EMPTY_TASKS, useTaskStore, type BulkTask } from '../store/tasks';
import { useToastStore } from '../store/toast';
import { useUiStore } from '../store/ui';
import { Button } from './ui';

/** The mark a record carries, chosen by what it does rather than by its state. */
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

function settled(job: JobRecord): boolean {
  return job.status !== 'running' && job.status !== 'queued' && job.status !== 'paused';
}

/** One row of the corner window, whichever store wrote it. */
interface Entry {
  at: number;
  job: JobRecord | null;
  task: BulkTask | null;
}

/** The record behind a row, whichever store wrote it. */
function entryId(entry: Entry): string {
  return entry.job?.id ?? entry.task?.id ?? '';
}

/** Whether a row is still moving, which is what makes it worth interrupting. */
function entryRunning(entry: Entry): boolean {
  return entry.job ? !settled(entry.job) : entry.task?.running === true;
}

/**
 * The corner window: the newest few pieces of work, whatever started them.
 *
 * Rows written by the backend (a bulk write, a copy, a migration) and runs kept
 * in this window's memory (a tree delete, a rename) are one list, because the
 * operator asked for one place to watch them. It is deliberately not a page:
 * five rows, a meter where the work counted keys, a stop while it moves, and a
 * way into the task centre for everything else.
 */
export function TaskDock({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation();
  const recent = useJobsStore((state) => state.recent);
  const refreshRecent = useJobsStore((state) => state.refreshRecent);
  const tasks = useTaskStore((state) => state.byConn[connectionId] ?? EMPTY_TASKS);
  const setActivePanel = useUiStore((state) => state.setActivePanel);
  const dockHidden = useUiStore((state) => state.dockHidden);
  const setDockHidden = useUiStore((state) => state.setDockHidden);

  // Newest first, whichever store wrote it. A local run has no backend row to
  // borrow a stamp from, so it carries the moment it began.
  const entries = useMemo<Entry[]>(() => {
    const merged: Entry[] = [
      ...recent.map((job) => ({ at: job.startedAt, job, task: null })),
      ...tasks.map((task) => ({ at: task.startedAt, job: null, task })),
    ];
    return merged.sort((left, right) => right.at - left.at);
  }, [recent, tasks]);

  const running = entries.filter(entryRunning).length;

  // The rows already on screen. Closing the window is an answer about those
  // rows, not a promise to miss everything after them: the next run opens it
  // again, or one click would hide the work for the rest of the session.
  const seen = useRef<Set<string>>(new Set());
  useEffect(() => {
    const fresh = entries.filter((entry) => !seen.current.has(entryId(entry)));
    for (const entry of fresh) {
      seen.current.add(entryId(entry));
    }
    if (dockHidden && fresh.some(entryRunning)) {
      setDockHidden(false);
    }
  }, [entries, dockHidden, setDockHidden]);

  // The window is the only reader of these rows, so it keeps them fresh itself:
  // often while something moves, lazily once the list is at rest. The backend
  // writes a running job's tally every few hundred milliseconds, so reading it
  // at a similar cadence is what makes the meter here match the run.
  const busy = running > 0;
  useEffect(() => {
    let timer = 0;
    let alive = true;
    const tick = async () => {
      await refreshRecent();
      if (!alive) {
        return;
      }
      timer = window.setTimeout(() => void tick(), busy ? 800 : 6000);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [refreshRecent, busy]);

  if (dockHidden || entries.length === 0) {
    return null;
  }

  return (
    <section className="task-window" aria-label={t('task.window')}>
      <header className="task-window__head">
        <span className="task-window__title">
          <ClipboardCheck size={13} aria-hidden="true" />
          {t('task.window')}
        </span>
        {running > 0 ? (
          <span className="task-window__running mono">{t('task.running', { n: running })}</span>
        ) : null}
        <button type="button" className="task-window__all" onClick={() => setActivePanel('tasks')}>
          {t('task.openCentre')}
          <ArrowRight size={11} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="task-window__close"
          aria-label={t('task.closeWindow')}
          data-tooltip={t('task.closeWindow')}
          onClick={() => setDockHidden(true)}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </header>
      <ul className="archive-jobs task-window__list">
        {entries.map((entry) =>
          entry.job ? (
            <JobRow key={entry.job.id} job={entry.job} />
          ) : entry.task ? (
            <TaskRow key={entry.task.id} task={entry.task} />
          ) : null,
        )}
      </ul>
    </section>
  );
}

/** A record the backend wrote: its tally is the row itself, so the meter only
 *  has to be painted, not kept. */
function JobRow({ job }: { job: JobRecord }) {
  const { t, i18n } = useTranslation();
  const profiles = useConnectionStore((state) => state.profiles);
  const pushToast = useToastStore((state) => state.push);
  const [stopping, setStopping] = useState(false);
  const done = settled(job);
  const percent = migratePercent(job.done, job.total);
  const Icon = KIND_ICONS[job.kind];
  const source = profiles.find((profile) => profile.id === job.conn)?.name;
  const target =
    job.targetConn === null
      ? null
      : profiles.find((profile) => profile.id === job.targetConn)?.name;
  // An export's detail is where the file went; no other kind hands something
  // back to the file manager.
  const file = job.kind === 'export' ? job.detail : null;

  async function stop() {
    setStopping(true);
    try {
      await useJobsStore.getState().cancel(job.id);
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setStopping(false);
    }
  }

  async function dismiss() {
    try {
      await useJobsStore.getState().dismiss(job.id);
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
  }

  /** The file is right there in the record, so the row hands it back. */
  async function reveal(path: string) {
    try {
      await api.revealExport(path);
    } catch (cause) {
      const failure = toIpcError(cause);
      pushToast(
        'error',
        failure.code === 'notFound' ? t('jobs.fileMissing') : t('jobs.revealFailed'),
      );
    }
  }

  return (
    <li className={`archive-job${done ? '' : ' archive-job--running'}`}>
      <span className="archive-job__icon">
        {done ? (
          <Icon size={13} aria-hidden="true" />
        ) : (
          <Loader2 size={13} className="spin" aria-hidden="true" />
        )}
      </span>
      <div className="archive-job__main">
        <div className="archive-job__head">
          <span className="archive-job__kind" title={job.title || undefined}>
            {job.title || t(`jobs.kind.${job.kind}`)}
          </span>
          <span className="archive-job__tally mono">
            {job.done.toLocaleString()} / {job.total.toLocaleString()}
          </span>
        </div>
        {job.total > 0 ? (
          <div className="archive-job__meter-row">
            <div
              className="batch-meter archive-job__meter"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={Math.max(job.total, job.done)}
              aria-valuenow={job.done}
            >
              <span style={{ width: `${percent}%` }} />
            </div>
            <span className="archive-job__percent mono">{percent}%</span>
          </div>
        ) : null}
        <p className="archive-job__note mono">
          {source ?? t('jobs.unknownConn')} · db{job.db}
          {target === null ? null : (
            <>
              {' '}
              <ArrowRight size={9} aria-hidden="true" /> {target} · db{job.targetDb ?? 0}
            </>
          )}
        </p>
        {job.error ? (
          <p className="archive-job__note archive-job__note--error">{job.error}</p>
        ) : done ? (
          <>
            <p className={`archive-job__note archive-job__note--${JOB_TONE[job.status]}`}>
              {t(`jobs.status.${job.status}`)}
              {job.finishedAt === null ? null : (
                <span className="archive-job__when mono">
                  {formatShortTime(job.finishedAt, i18n.language)}
                </span>
              )}
            </p>
            {job.failed > 0 && job.failures.length > 0 ? (
              <p
                className={`archive-job__note archive-job__note--${
                  job.status === 'partial' ? 'warning' : 'error'
                }`}
              >
                {t('jobs.failureSummary', {
                  n: job.failed.toLocaleString(),
                  reason: job.failures[0].reason,
                })}
              </p>
            ) : null}
          </>
        ) : null}
      </div>
      {done && file !== null ? (
        <button
          type="button"
          className="archive-job__reveal"
          aria-label={t('jobs.revealFile')}
          data-tooltip={t('jobs.revealFile')}
          onClick={() => void reveal(file)}
        >
          <FolderOpen size={13} aria-hidden="true" />
        </button>
      ) : null}
      {done ? (
        <button
          type="button"
          className="archive-job__dismiss"
          aria-label={t('jobs.dismiss')}
          data-tooltip={t('jobs.dismiss')}
          onClick={() => void dismiss()}
        >
          <X size={13} aria-hidden="true" />
        </button>
      ) : (
        <Button
          variant="ghost"
          small
          icon={<Ban size={12} aria-hidden="true" />}
          disabled={stopping}
          onClick={() => void stop()}
        >
          {stopping ? t('task.stopping') : t('jobs.cancel')}
        </Button>
      )}
    </li>
  );
}

/** A run the window itself is keeping: a tree delete or a rename, neither of
 *  which has a backend row to read from. */
function TaskRow({ task }: { task: BulkTask }) {
  const { t } = useTranslation();
  const cancel = useTaskStore((state) => state.cancel);
  const dismiss = useTaskStore((state) => state.dismiss);
  const percent =
    task.total === 0 ? 0 : Math.min(100, Math.round((task.done / task.total) * 100));
  // A quiet run has no steps to paint: its row says the work is under way and
  // then states the result once. A 0% frame would read as a stalled delete.
  const metered = !task.quiet;
  const Icon = task.kind === 'rename' ? Pencil : Trash2;

  return (
    <li className={`archive-job${task.running ? ' archive-job--running' : ''}`}>
      <span className="archive-job__icon archive-job__icon--bulk">
        {task.running ? (
          <Loader2 size={13} className="spin" aria-hidden="true" />
        ) : (
          <Icon size={13} aria-hidden="true" />
        )}
      </span>
      <div className="archive-job__main">
        <div className="archive-job__head">
          <span className="archive-job__kind">{task.label}</span>
          {metered ? (
            <span className="archive-job__tally mono">
              {task.done.toLocaleString()} / {task.total.toLocaleString()}
            </span>
          ) : null}
        </div>
        {metered ? (
          <div className="archive-job__meter-row">
            <div
              className="batch-meter archive-job__meter"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={task.total}
              aria-valuenow={task.done}
            >
              <span style={{ width: `${percent}%` }} />
            </div>
            <span className="archive-job__percent mono">{percent}%</span>
          </div>
        ) : null}
        {/* A quiet row has no numbers, so its one line says what the spinner
            and the stop already imply: the run is still going. */}
        {!metered && task.running ? (
          <p className="archive-job__note">{t('task.inProgress')}</p>
        ) : null}
        <TaskNote task={task} />
      </div>
      {task.running ? (
        <Button
          variant="ghost"
          small
          icon={<Ban size={12} aria-hidden="true" />}
          disabled={task.stopping}
          onClick={() => cancel(task.id)}
        >
          {task.stopping ? t('task.stopping') : t('task.stop')}
        </Button>
      ) : (
        <button
          type="button"
          className="archive-job__dismiss"
          aria-label={t('task.dismiss')}
          data-tooltip={t('task.dismiss')}
          onClick={() => dismiss(task.id)}
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

/** The one line a finished run leaves behind: how much, or what went wrong. */
function TaskNote({ task }: { task: BulkTask }) {
  const { t, i18n } = useTranslation();
  if (task.error) {
    return <p className="archive-job__note archive-job__note--error">{task.error}</p>;
  }
  if (task.running) {
    return null;
  }
  // When a local run settled, said the way the backend's rows say it.
  const when =
    task.finishedAt === null ? null : (
      <span className="archive-job__when mono">
        {formatShortTime(task.finishedAt, i18n.language)}
      </span>
    );
  // A rename reports the names it could not take: the rule was applied, and
  // these are the targets that already belonged to another key.
  const taken =
    task.conflicts.length > 0 ? (
      <span className="archive-job__conflicts">
        {t('task.namesTaken', { n: task.conflicts.length.toLocaleString() })}
        <span className="mono" title={task.conflicts.slice(0, 3).join(', ')}>
          {' '}
          {task.conflicts.slice(0, 3).join(', ')}
          {task.conflicts.length > 3 ? ` +${task.conflicts.length - 3}` : ''}
        </span>
      </span>
    ) : null;
  if (task.done < task.total) {
    return (
      <p className="archive-job__note archive-job__note--cancelled">
        {t('task.stopped', {
          done: task.done.toLocaleString(),
          total: task.total.toLocaleString(),
        })}
        {taken}
        {when}
      </p>
    );
  }
  return (
    <p className="archive-job__note archive-job__note--success">
      {t(task.kind === 'rename' ? 'task.renameDone' : 'task.deleteDone', {
        n: task.affected.toLocaleString(),
      })}
      {taken}
      {when}
    </p>
  );
}
