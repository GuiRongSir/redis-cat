import { Input, InputNumber } from 'antd';
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  ChevronDown,
  Download,
  Gauge,
  Loader2,
  Pencil,
  Play,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatBytes } from '../lib/format';
import { formatShortTime, formatTimestamp } from '../lib/history';
import { api, toIpcError } from '../lib/ipc';
import {
  MIGRATION_CONFLICTS,
  RUN_TONE,
  buildRequest,
  endLabel,
  formatDuration,
  formToTask,
  migratePercent,
  parkedRate,
  runElapsed,
  sameDatabase,
  skipMovesNothing,
  splitConflicts,
  targetTooOld,
  taskToForm,
  type MigrationForm,
} from '../lib/migrate';
import type {
  ConnectionProfile,
  ConnectionRuntime,
  ErrorCode,
  MigrateRun,
  MigrateTask,
  MigrateTaskView,
  MigrationConflict,
  MigrationEstimate,
  MigrationMode,
  StoppedMigration,
} from '../lib/types';
import { useConnectionStore } from '../store/connections';
import { useEditionStore } from '../store/edition';
import { useMigrateStore, type LiveWalk } from '../store/migrate';
import { useToastStore } from '../store/toast';
import { DatabaseSelect } from './DatabaseSelect';
import { LicenseLimitNotice } from './LicenseLimitNotice';
import { Badge, Button, Modal, Select, ToggleRow, type SelectOption } from './ui';

/** One open connection, the way both ends of a walk and the form read it. */
export interface LiveEnd {
  profile: ConnectionProfile;
  runtime: ConnectionRuntime;
}

/** Codes that mean an end of the walk could not be opened at all. */
const UNREACHABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'connectionRefused',
  'dnsFailed',
  'tlsError',
  'sshError',
  'sshHostKey',
  'notFound',
]);

/** Databases are numbered from zero; a standalone reports how many it keeps,
 *  while a cluster has one keyspace and refuses any other number. */
function lastDb(runtime: ConnectionRuntime | null): number {
  if (!runtime || runtime.mode === 'cluster') {
    return 0;
  }
  return Math.max(1, runtime.databases || 16) - 1;
}

/** A walk between two databases of one instance duplicates each value inside the
 *  server, so no payload crosses this process: its byte count is unknown, not
 *  zero. */
function runBytes(bytes: number, moved: number): string {
  return bytes === 0 && moved > 0 ? '—' : formatBytes(bytes);
}

/** The connections that are open right now, which is what a walk needs at both
 *  ends and what the plan form offers. */
export function useLiveEnds(): LiveEnd[] {
  const profiles = useConnectionStore((state) => state.profiles);
  const runtimes = useConnectionStore((state) => state.runtimes);
  return useMemo(
    () =>
      profiles
        .map((profile) => ({ profile, runtime: runtimes[profile.id] ?? null }))
        .filter((entry): entry is LiveEnd =>
          Boolean(entry.runtime && entry.runtime.status === 'connected'),
        ),
    [profiles, runtimes],
  );
}

/** The form a plan that has never been saved opens as. */
function freshForm(): MigrationForm {
  return {
    sourceId: '',
    sourceDb: 0,
    targetId: '',
    targetDb: 0,
    pattern: '',
    conflict: 'skip',
    mode: 'payload',
    keepTtl: true,
    keysPerSecond: 0,
    verify: true,
    limit: 0,
    allDbs: false,
  };
}

interface TaskDetailProps {
  view: MigrateTaskView;
  runs: MigrateRun[];
  offers: StoppedMigration[];
  liveEnds: LiveEnd[];
  /** Whether this plan has already run. A plan runs once, so nothing offers it
   *  again: the record it left is what the detail is read for. */
  spent?: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onExport: (run: MigrateRun) => void;
  onResume: (job: string) => void;
}

/** The task in hand: its rules, the run it is making, and every run it has made. */
export function TaskDetail({
  view,
  runs,
  offers,
  liveEnds,
  spent = false,
  onEdit,
  onDelete,
  onExport,
  onResume,
}: TaskDetailProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const live = useMigrateStore((state) => state.live);
  const pushToast = useToastStore((state) => state.push);
  const { task } = view;

  const [estimate, setEstimate] = useState<MigrationEstimate | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [starting, setStarting] = useState(false);
  const [notice, setNotice] = useState<{ message: string; hint: string | null } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [autoOpened, setAutoOpened] = useState(false);

  const form = taskToForm(task);
  const sourceReady = liveEnds.some((entry) => entry.profile.id === task.sourceId);
  const targetReady = liveEnds.some((entry) => entry.profile.id === task.targetId);
  const blocked = sameDatabase(form)
    ? t('migrate.sameDatabase')
    : skipMovesNothing(form)
      ? t('migrate.skipNoop')
      : parkedRate(form)
        ? t('migrate.parkedRate')
        : null;
  const tooOld = estimate !== null && form.mode === 'payload' && targetTooOld(estimate);
  const walking = runs.some((run) => run.status === 'running');
  const canStart =
    !spent && sourceReady && targetReady && blocked === null && !tooOld && !walking && !starting;
  // Which ends are closed, named the way the header names them, so the notice
  // says what to go and open instead of "the source or the destination".
  const offlineEnds = [
    sourceReady ? null : `${task.sourceName} · ${endLabel(task, 'source', t('migrate.allDbs'))}`,
    targetReady ? null : `${task.targetName} · ${endLabel(task, 'target', t('migrate.allDbs'))}`,
  ]
    .filter(Boolean)
    .join(' / ');

  /**
   * A start that could not open an instance is the one worth guiding. A timeout
   * is not that: both ends can be open and one server merely slow, so it gets
   * advice about time rather than about connecting.
   */
  function reportFailure(cause: unknown) {
    const error = toIpcError(cause);
    const hint =
      error.code === 'timeout'
        ? t('migrate.timeoutHint')
        : UNREACHABLE.has(error.code)
          ? t('migrate.endHint')
          : null;
    setNotice({ message: error.message, hint });
  }

  // An edited task makes the last preflight a claim about rules it no longer
  // carries, so the figures go rather than being read as the task's own.
  useEffect(() => {
    setEstimate(null);
  }, [task.updatedAt]);

  // The run in flight is the one the reader came for, so it opens on arrival;
  // otherwise the newest run does, once per task.
  useEffect(() => {
    const walkingRun = runs.find((run) => run.status === 'running');
    if (walkingRun) {
      setExpanded(walkingRun.id);
      return;
    }
    if (!autoOpened && runs.length > 0) {
      setExpanded(runs[0].id);
      setAutoOpened(true);
    }
  }, [runs, autoOpened]);

  async function onEstimate() {
    setEstimating(true);
    setNotice(null);
    try {
      setEstimate(await api.migrateEstimate(buildRequest(form, 0)));
    } catch (cause) {
      setEstimate(null);
      reportFailure(cause);
    } finally {
      setEstimating(false);
    }
  }

  async function onStart() {
    if (!canStart) {
      return;
    }
    setStarting(true);
    setNotice(null);
    try {
      await useMigrateStore.getState().start(task.id, estimate?.keys ?? 0);
    } catch (cause) {
      reportFailure(cause);
    } finally {
      setStarting(false);
    }
  }

  async function onStop(job: string) {
    try {
      await useMigrateStore.getState().cancel(job);
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
  }

  async function onDiscard(job: string) {
    try {
      await useMigrateStore.getState().discard(job);
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
  }

  return (
    <section className="migrate__detail" aria-label={task.name}>
      <header className="migrate-head">
        <div className="migrate-head__title">
          <h2 className="migrate-head__name">{task.name}</h2>
          <p className="migrate-head__route mono">
            {task.sourceName} · {endLabel(task, 'source', t('migrate.allDbs'))}
            <ArrowRight size={11} aria-hidden="true" />
            {task.targetName} · {endLabel(task, 'target', t('migrate.allDbs'))}
          </p>
        </div>
        <div className="migrate-head__actions">
          {spent ? null : (
            <Button
              variant="ghost"
              small
              icon={<Pencil size={12} aria-hidden="true" />}
              onClick={onEdit}
            >
              {t('migrate.edit')}
            </Button>
          )}
          <Button
            variant="ghost"
            small
            icon={<Trash2 size={12} aria-hidden="true" />}
            disabled={walking}
            onClick={onDelete}
          >
            {t('migrate.delete')}
          </Button>
          {spent ? null : (
            <>
              <Button
                variant="secondary"
                small
                icon={
                  estimating ? (
                    <Loader2 size={12} className="spin" aria-hidden="true" />
                  ) : (
                    <Gauge size={12} aria-hidden="true" />
                  )
                }
                disabled={estimating}
                onClick={() => void onEstimate()}
              >
                {t('migrate.estimate')}
              </Button>
              <Button
                variant="primary"
                small
                icon={<Play size={12} aria-hidden="true" />}
                disabled={!canStart}
                loading={starting}
                onClick={() => void onStart()}
              >
                {t('migrate.start')}
              </Button>
            </>
          )}
        </div>
      </header>

      {!sourceReady || !targetReady ? (
        <p className="migrate-notice">
          <AlertTriangle size={13} aria-hidden="true" />
          {t('migrate.offline', { ends: offlineEnds })}
        </p>
      ) : null}
      {blocked ? (
        <p className="migrate-notice">
          <AlertTriangle size={13} aria-hidden="true" />
          {blocked}
        </p>
      ) : null}
      {tooOld && estimate ? (
        <p className="migrate-notice">
          <AlertTriangle size={13} aria-hidden="true" />
          {t('migrate.tooOld', { version: estimate.targetVersion })}
        </p>
      ) : null}
      {notice ? (
        <>
          <p className="migrate-notice migrate-notice--error" role="alert">
            {notice.message}
          </p>
          {notice.hint ? <p className="migrate-notice">{notice.hint}</p> : null}
        </>
      ) : null}
      {estimate ? <EstimateView estimate={estimate} mode={form.mode} /> : null}

      <dl className="migrate-facts">
        <div>
          <dt>{t('migrate.pattern')}</dt>
          <dd className="mono">{task.pattern ?? t('migrate.allKeys')}</dd>
        </div>
        <div>
          <dt>{t('migrate.conflictLabel')}</dt>
          <dd>{t(`migrate.conflict.${task.conflict}`)}</dd>
        </div>
        <div>
          <dt>{t('migrate.mode')}</dt>
          <dd>{task.mode === 'rebuild' ? t('migrate.rebuild') : t('migrate.payload')}</dd>
        </div>
        <div>
          <dt>{t('migrate.rate')}</dt>
          <dd className="mono">
            {task.keysPerSecond > 0
              ? t('migrate.rateValue', { n: task.keysPerSecond.toLocaleString() })
              : t('migrate.unlimited')}
          </dd>
        </div>
        <div>
          <dt>{t('migrate.limit')}</dt>
          <dd className="mono">
            {task.limit === null ? t('migrate.unlimited') : task.limit.toLocaleString()}
          </dd>
        </div>
        <div>
          <dt>{t('migrate.keepTtl')}</dt>
          <dd>{task.keepTtl ? t('migrate.on') : t('migrate.off')}</dd>
        </div>
        <div>
          <dt>{t('migrate.verify')}</dt>
          <dd>{task.verify ? t('migrate.on') : t('migrate.off')}</dd>
        </div>
        <div>
          <dt>{t('migrate.created')}</dt>
          <dd className="mono">{formatTimestamp(task.createdAt, locale)}</dd>
        </div>
      </dl>

      <section className="migrate-runs" aria-label={t('migrate.runs')}>
        <header className="migrate-runs__head">
          <h3 className="migrate-runs__title">{t('migrate.runs')}</h3>
          <span className="migrate-runs__count mono">
            {t('migrate.runCount', { n: view.runCount.toLocaleString() })}
          </span>
        </header>
        {runs.length === 0 ? (
          // A count the task list already knows means the history is still on its
          // way, so nothing is claimed about it yet.
          view.runCount === 0 ? <p className="migrate-runs__empty">{t('migrate.noRuns')}</p> : null
        ) : (
          <ul className="migrate-runs__list">
            {runs.map((run) => (
              <RunRow
                key={run.id}
                run={run}
                live={live[run.id]}
                locale={locale}
                offer={offers.find((entry) => entry.job === run.id) ?? null}
                open={expanded === run.id}
                onToggle={() => setExpanded((current) => (current === run.id ? null : run.id))}
                onStop={() => void onStop(run.id)}
                onResume={() => onResume(run.id)}
                onDiscard={() => void onDiscard(run.id)}
                onExport={() => onExport(run)}
              />
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}

/** What a preflight found, read before a run is worth starting. */
function EstimateView({ estimate, mode }: { estimate: MigrationEstimate; mode: MigrationMode }) {
  const { t } = useTranslation();
  return (
    <div className="migrate-estimate">
      <dl className="migrate-estimate__figures">
        <div>
          <dt>{t('migrate.estKeys')}</dt>
          <dd className="mono">{estimate.keys.toLocaleString()}</dd>
        </div>
        <div>
          <dt>{t('migrate.estBytes')}</dt>
          <dd className="mono">{formatBytes(estimate.bytes)}</dd>
        </div>
        <div>
          <dt>{t('migrate.estOccupied')}</dt>
          <dd className="mono">{estimate.occupied.toLocaleString()}</dd>
        </div>
      </dl>
      <p className="migrate-estimate__versions mono">
        {estimate.sourceVersion} <ArrowRight size={11} aria-hidden="true" />{' '}
        {estimate.targetVersion}
      </p>
      {mode === 'rebuild' ? (
        <p className="migrate-notice">
          <AlertTriangle size={12} aria-hidden="true" />
          {t('migrate.rebuildLimits')}
        </p>
      ) : null}
    </div>
  );
}

interface RunRowProps {
  run: MigrateRun;
  live: LiveWalk | undefined;
  locale: string;
  offer: StoppedMigration | null;
  open: boolean;
  onToggle: () => void;
  onStop: () => void;
  onResume: () => void;
  onDiscard: () => void;
  onExport: () => void;
}

/** One run in the history: a line that opens into everything it recorded. */
function RunRow({
  run,
  live,
  locale,
  offer,
  open,
  onToggle,
  onStop,
  onResume,
  onDiscard,
  onExport,
}: RunRowProps) {
  const { t } = useTranslation();
  const elapsed = runElapsed(run);
  const total = live?.total ?? run.total;
  const moved = live?.moved ?? run.moved;
  return (
    <li className={`migrate-run${open ? ' migrate-run--open' : ''}`}>
      <button
        type="button"
        className="migrate-run__toggle"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Badge tone={RUN_TONE[run.status]}>{t(`migrate.runStatus.${run.status}`)}</Badge>
        <span className="migrate-run__when mono">{formatShortTime(run.startedAt, locale)}</span>
        <span className="migrate-run__span mono">
          {elapsed === null ? '' : formatDuration(elapsed)}
        </span>
        <span className="migrate-run__tally mono">
          {moved.toLocaleString()} / {total.toLocaleString()}
        </span>
        <ChevronDown className="migrate-run__caret" size={13} aria-hidden="true" />
      </button>
      {open ? (
        <RunBody
          run={run}
          live={live}
          locale={locale}
          offer={offer}
          onStop={onStop}
          onResume={onResume}
          onDiscard={onDiscard}
          onExport={onExport}
        />
      ) : null}
    </li>
  );
}

interface RunBodyProps {
  run: MigrateRun;
  live: LiveWalk | undefined;
  locale: string;
  offer: StoppedMigration | null;
  onStop: () => void;
  onResume: () => void;
  onDiscard: () => void;
  onExport: () => void;
}

/** A run's record: the meter while it walks, the report once it has settled. */
function RunBody({ run, live, locale, offer, onStop, onResume, onDiscard, onExport }: RunBodyProps) {
  const { t } = useTranslation();
  const running = run.status === 'running';
  const total = live?.total ?? run.total;
  const scanned = live?.scanned ?? run.scanned;
  const moved = live?.moved ?? run.moved;
  const skipped = live?.skipped ?? run.skipped;
  const failed = live?.failed ?? run.failed;
  const bytes = live?.bytes ?? run.bytes;
  const percent = migratePercent(scanned, total);
  const elapsed = runElapsed(run);
  const { shown, hidden } = splitConflicts(run.conflicts);

  const figures = running
    ? [
        { label: t('migrate.moved'), value: moved.toLocaleString() },
        { label: t('migrate.skipped'), value: skipped.toLocaleString() },
        { label: t('migrate.failedCount'), value: failed.toLocaleString() },
        { label: t('migrate.bytes'), value: runBytes(bytes, moved) },
      ]
    : [
        { label: t('migrate.moved'), value: run.moved.toLocaleString() },
        { label: t('migrate.skipped'), value: run.skipped.toLocaleString() },
        { label: t('migrate.failedCount'), value: run.failed.toLocaleString() },
        { label: t('migrate.bytes'), value: runBytes(run.bytes, run.moved) },
        { label: t('migrate.duration'), value: elapsed === null ? '' : formatDuration(elapsed) },
        {
          label: t('migrate.finished'),
          value: run.finishedAt === null ? '' : formatTimestamp(run.finishedAt, locale),
        },
      ];

  return (
    <div className="migrate-run__body">
      {running ? (
        <div className="migrate-run__meter-row">
          <div
            className="batch-meter migrate-run__meter"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={scanned}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
          <span className="migrate-run__percent mono">{percent}%</span>
        </div>
      ) : null}

      <dl className="migrate-run__figures">
        {figures.map((figure) => (
          <div key={figure.label}>
            <dt>{figure.label}</dt>
            <dd className="mono">{figure.value}</dd>
          </div>
        ))}
      </dl>

      {running && live?.current ? (
        <p className="migrate-run__current mono" title={live.current}>
          {live.current}
        </p>
      ) : null}

      {run.error ? <p className="migrate-run__error">{run.error}</p> : null}

      {shown.length > 0 ? (
        <p className="migrate-run__conflicts mono">
          {t('migrate.conflictList')} {shown.join(', ')}
          {hidden > 0 ? ` +${hidden}` : ''}
        </p>
      ) : null}

      {run.failures.length > 0 ? (
        <div className="migrate-run__failures">
          <p className="migrate-run__failures-head">{t('migrate.failureList')}</p>
          <ul>
            {run.failures.map((failure) => (
              <li key={failure.key}>
                <span className="mono">{failure.key}</span>
                <span>{failure.reason}</span>
              </li>
            ))}
          </ul>
          {run.failuresTruncated ? (
            <p className="migrate-run__more">{t('migrate.failuresTruncated', { n: 200 })}</p>
          ) : null}
        </div>
      ) : null}

      {run.resumedFrom ? (
        <p className="migrate-run__note">
          {t('migrate.resumedFrom')} · <span className="mono">{run.cursor.toLocaleString()}</span>
        </p>
      ) : null}

      <div className="migrate-run__actions">
        {running ? (
          <Button
            variant="ghost"
            small
            icon={<Ban size={12} aria-hidden="true" />}
            onClick={onStop}
          >
            {t('migrate.stop')}
          </Button>
        ) : null}
        {offer ? (
          <>
            <Button
              variant="secondary"
              small
              icon={<RotateCcw size={12} aria-hidden="true" />}
              onClick={onResume}
            >
              {t('migrate.resume')}
            </Button>
            <Button variant="ghost" small onClick={onDiscard}>
              {t('migrate.discard')}
            </Button>
          </>
        ) : null}
        {!running ? (
          <Button
            variant="ghost"
            small
            icon={<Download size={12} aria-hidden="true" />}
            onClick={onExport}
          >
            {t('migrate.export')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

interface TaskDialogProps {
  open: boolean;
  base: MigrateTask | null;
  liveEnds: LiveEnd[];
  onClose: () => void;
  onSaved: (task: MigrateTask) => void;
}

/** New and edit in one form: a task is nothing but the rules it carries. */
export function TaskDialog({ open, base, liveEnds, onClose, onSaved }: TaskDialogProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [form, setForm] = useState<MigrationForm>(freshForm);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const migrateLimits = useEditionStore((state) => state.info?.limits ?? null);
  const basicEdition = useEditionStore((state) => state.info?.edition === 'basic');

  useEffect(() => {
    if (!open) {
      return;
    }
    setName(base?.name ?? '');
    setForm(base ? taskToForm(base) : freshForm());
    setNotice(null);
    setSaving(false);
  }, [open, base]);

  const sourceRuntime =
    liveEnds.find((entry) => entry.profile.id === form.sourceId)?.runtime ?? null;
  const targetRuntime =
    liveEnds.find((entry) => entry.profile.id === form.targetId)?.runtime ?? null;

  const blocked = sameDatabase(form)
    ? t('migrate.sameDatabase')
    : skipMovesNothing(form)
      ? t('migrate.skipNoop')
      : parkedRate(form)
        ? t('migrate.parkedRate')
        : null;
  const canSave =
    name.trim().length > 0 && form.sourceId !== '' && form.targetId !== '' && blocked === null;

  /** Every open connection, plus the saved end when that server is not open now. */
  function connectionChoices(writable: boolean): SelectOption[] {
    const choices: SelectOption[] = liveEnds
      .filter((entry) => (writable ? !entry.profile.readOnly : true))
      .map((entry) => ({ value: entry.profile.id, label: entry.profile.name }));
    const heldId = writable ? base?.targetId : base?.sourceId;
    const heldName = writable ? base?.targetName : base?.sourceName;
    if (heldId && heldName && !choices.some((choice) => choice.value === heldId)) {
      choices.unshift({ value: heldId, label: heldName, disabled: true });
    }
    return choices;
  }

  function patch(next: Partial<MigrationForm>) {
    setForm((current) => ({ ...current, ...next }));
  }

  async function save() {
    if (!canSave || saving) {
      return;
    }
    setSaving(true);
    setNotice(null);
    const ends = {
      sourceName:
        liveEnds.find((entry) => entry.profile.id === form.sourceId)?.profile.name ??
        base?.sourceName ??
        form.sourceId,
      targetName:
        liveEnds.find((entry) => entry.profile.id === form.targetId)?.profile.name ??
        base?.targetName ??
        form.targetId,
    };
    try {
      const saved = await useMigrateStore
        .getState()
        .saveTask(formToTask(name, form, ends, base ?? undefined));
      onSaved(saved);
    } catch (cause) {
      setNotice(toIpcError(cause).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={saving ? () => {} : onClose}
      labelledBy="migrate-task-title"
      className="migrate-edit"
      zIndex={1200}
    >
      <form
        className="modal__panel"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <ArrowRight size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="migrate-task-title">
                {base ? t('migrate.editTask') : t('migrate.newTask')}
              </h2>
            </div>
          </div>
        </header>

        <div className="modal__body">
          <label className="migrate-edit__field">
            <span className="field__label">{t('migrate.name')}</span>
            <Input
              value={name}
              maxLength={80}
              placeholder={t('migrate.namePlaceholder')}
              data-autofocus
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <div className="migrate-edit__ends">
            <div className="migrate-edit__end">
              <span className="migrate-edit__label">{t('migrate.source')}</span>
              <Select
                ariaLabel={t('migrate.source')}
                value={form.sourceId || undefined}
                placeholder={t('migrate.chooseConnection')}
                options={connectionChoices(false)}
                onChange={(value) => patch({ sourceId: String(value), sourceDb: 0 })}
              />
              <DatabaseSelect
                ariaLabel={t('migrate.sourceDb')}
                value={form.sourceDb}
                max={lastDb(sourceRuntime)}
                disabled={!sourceRuntime || form.allDbs}
                onChange={(next) => patch({ sourceDb: next })}
              />
            </div>
            <ArrowRight className="migrate-edit__arrow" size={16} aria-hidden="true" />
            <div className="migrate-edit__end">
              <span className="migrate-edit__label">{t('migrate.target')}</span>
              <Select
                ariaLabel={t('migrate.target')}
                value={form.targetId || undefined}
                placeholder={t('migrate.chooseConnection')}
                options={connectionChoices(true)}
                onChange={(value) => patch({ targetId: String(value), targetDb: 0 })}
              />
              <DatabaseSelect
                ariaLabel={t('migrate.targetDb')}
                value={form.targetDb}
                max={lastDb(targetRuntime)}
                disabled={!targetRuntime || form.allDbs}
                onChange={(next) => patch({ targetDb: next })}
              />
            </div>
          </div>

          <div className="migrate-edit__grid">
            <label className="migrate-edit__field">
              <span className="field__label">{t('migrate.pattern')}</span>
              <Input
                value={form.pattern}
                placeholder={t('migrate.patternPlaceholder')}
                onChange={(event) => patch({ pattern: event.target.value })}
                allowClear
              />
            </label>
            <label className="migrate-edit__field">
              <span className="field__label">{t('migrate.rate')}</span>
              {/* An empty field and a zero mean the same thing here: no budget
                  to keep, so the walk runs as fast as the two servers allow. */}
              <InputNumber
                value={form.keysPerSecond > 0 ? form.keysPerSecond : null}
                min={0}
                step={100}
                placeholder={t('migrate.ratePlaceholder')}
                onChange={(value) => patch({ keysPerSecond: Number(value ?? 0) })}
              />
            </label>
            <label className="migrate-edit__field">
              <span className="field__label">{t('migrate.limit')}</span>
              {/* Zero and an empty field both mean "no cap", so the field stays
                  empty and carries the same kind of reminder the glob does. */}
              <InputNumber
                value={form.limit > 0 ? form.limit : null}
                min={0}
                step={100}
                placeholder={t('migrate.limitPlaceholder')}
                onChange={(value) => patch({ limit: Number(value ?? 0) })}
              />
            </label>
            <label className="migrate-edit__field">
              <span className="field__label">{t('migrate.conflictLabel')}</span>
              <Select
                value={form.conflict}
                options={MIGRATION_CONFLICTS.map((value) => ({
                  value,
                  label: t(`migrate.conflict.${value}`),
                }))}
                onChange={(value) => patch({ conflict: value as MigrationConflict })}
              />
            </label>
          </div>

          <div className="migrate-edit__toggles">
            <ToggleRow
              id="migrate-all-dbs"
              label={t('migrate.allDbs')}
              checked={form.allDbs}
              onChange={(checked) => patch({ allDbs: checked })}
            />
            <ToggleRow
              id="migrate-rebuild"
              label={t('migrate.rebuild')}
              checked={form.mode === 'rebuild'}
              onChange={(checked) => patch({ mode: checked ? 'rebuild' : 'payload' })}
            />
            <ToggleRow
              id="migrate-keep-ttl"
              label={t('migrate.keepTtl')}
              checked={form.keepTtl}
              onChange={(checked) => patch({ keepTtl: checked })}
            />
            <ToggleRow
              id="migrate-verify"
              label={t('migrate.verify')}
              checked={form.verify}
              onChange={(checked) => patch({ verify: checked })}
            />
          </div>

          {blocked ? (
            <p className="migrate-notice">
              <AlertTriangle size={13} aria-hidden="true" />
              {blocked}
            </p>
          ) : null}

          {notice ? (
            <p className="modal__error" role="alert">
              {notice}
            </p>
          ) : null}
          {basicEdition && migrateLimits ? (
            <LicenseLimitNotice
              text={t('settings.licenseLimitMigrate', {
                keys: migrateLimits.migrateRunKeys,
                rate: migrateLimits.migrateRate,
              })}
            />
          ) : null}
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!canSave}>
            {t('migrate.save')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
