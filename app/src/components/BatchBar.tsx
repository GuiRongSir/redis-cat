import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Checkbox, Input } from 'antd';
import { AlertTriangle, ArrowRight, Download, Trash2, X } from 'lucide-react';

import { keyArchiveName } from '../lib/archive';
import { api, toIpcError } from '../lib/ipc';
import { versionVerdict } from '../lib/migrate';
import type { ArchiveFormat, ConnectionProfile, MigrationMode } from '../lib/types';
import { useArchiveStore } from '../store/archive';
import { selectionSize, useBatchStore, EMPTY_KEYS, type BatchSection } from '../store/batch';
import { useConnectionStore } from '../store/connections';
import { useEditionStore } from '../store/edition';
import { fileRun, openRun, stepRun } from '../store/jobs';
import { useKeyspaceStore } from '../store/keyspace';
import { useSavedKeysStore } from '../store/savedKeys';
import { unmeteredRun, useTaskStore, type TaskRun } from '../store/tasks';
import { useToastStore } from '../store/toast';
import { BatchRenamePane } from './BatchRenamePane';
import { ExportFormatPicker } from './ExportFormatPicker';
import { LicenseLimitNotice } from './LicenseLimitNotice';
import { SavePathField } from './SavePathField';
import { Button, Field, Select } from './ui';

interface BatchBarProps {
  profile: ConnectionProfile;
  databases: number;
  currentDb: number;
  /** Folder or filter the selection came from; names the exported file after it. */
  label: string;
  /** Clears the selection, which closes the panel with it. */
  onClose: () => void;
}

/// Seconds for the quick-expiry presets; the input still accepts any value.
const TTL_PRESETS: Array<[label: string, seconds: number]> = [
  ['5m', 5 * 60],
  ['1h', 60 * 60],
  ['1d', 24 * 60 * 60],
  ['7d', 7 * 24 * 60 * 60],
];

/** Above this many ticked keys the type breakdown is not asked for: the call
 *  would ship the whole selection across the bridge and ask the server for a
 *  tally that nobody reads at that scale — the count in the head already says
 *  how big the run is. */
const HISTOGRAM_MAX = 2_000;

/** Wait for the selection to settle before asking: ticking a folder should ask
 *  once, not once per row. */
const HISTOGRAM_DELAY = 250;

/// Redis type tokens ordered most-significant first for the breakdown chips.
/// The tokens are protocol terms, shown verbatim (no translation).
const TYPE_ORDER = [
  'string',
  'hash',
  'list',
  'set',
  'zset',
  'stream',
  'json',
  'bitmap',
  'geo',
  'hll',
  'module',
  'none',
];

/**
 * Contextual action panel for bulk-select mode. Mounted while a selection is
 * live. The head carries the count; below it the actions are grouped the way a
 * settings page groups them — a column of groups on the left, the operation of
 * the chosen group on the right — so each screen shows one task instead of a
 * wall of controls. How a run reports is the corner window's alone, so the
 * panel never repeats a meter or a result.
 */
export function BatchBar({
  profile,
  databases,
  currentDb,
  label,
  onClose,
}: BatchBarProps) {
  const { t } = useTranslation();
  const id = profile.id;
  const scope = `${id}:${currentDb}`;
  const selected = useBatchStore((state) => state.selected[scope] ?? EMPTY_KEYS);
  // The selection's size, whether it is a name list or a folder standing for
  // keys that never left the index.
  const count = useBatchStore((state) => selectionSize(state.selected, state.sweeps, scope));
  const run = useBatchStore((state) => state.run);
  const clearSelection = useBatchStore((state) => state.clear);
  const fillNames = useBatchStore((state) => state.fillNames);
  const startExport = useArchiveStore((state) => state.startExport);
  const pushToast = useToastStore((state) => state.push);

  const [ttlDraft, setTtlDraft] = useState('');
  // First click asks, the click on the answer runs the job. The prompt and the
  // closure are written together, so what is shown is what actually happens.
  const [confirm, setConfirm] = useState<{ prompt: string; run: () => void } | null>(null);
  function ask(prompt: string, run: () => void) {
    setConfirm({ prompt, run });
  }
  // Whether the delete paints as it goes or only reports its tally: a quiet run
  // drops every progress event and widens its steps four times over, which is
  // what makes it cheaper — not a different delete, only fewer round trips.
  const [deleteMode, setDeleteMode] = useState<'watch' | 'quiet'>('watch');
  // A bulk delete can leave dead pins and history rows behind; this asks once
  // whether those saved copies should go with the keys.
  const [deleteAlsoSaved, setDeleteAlsoSaved] = useState(true);
  // Which group is open lives in the store: a row's context menu asks for one
  // and the panel must land on it when the click turns the boxes on.
  const section = useBatchStore((state) => state.section);
  const setSection = useBatchStore((state) => state.setSection);
  const [format, setFormat] = useState<ArchiveFormat>('json');
  const [choosing, setChoosing] = useState(false);
  // The destination is settled here, beside the format, instead of a save sheet
  // raised after the run was already committed.
  const [path, setPath] = useState('');
  const [pathEdited, setPathEdited] = useState(false);
  const [clock] = useState(() => Date.now());
  // No assumed defaults anywhere in the transfer flow: the operator picks the
  // destination connection and (copy / move), then a target database, then a
  // conflict strategy, and only then can the single execute button fire.
  const [transferOp, setTransferOp] = useState<'copy' | 'move' | null>(null);
  // Where a transfer lands. The panel's own connection is the starting point,
  // because a transfer usually stays inside it; choosing another one is what
  // makes the payload cross a socket.
  const [targetConn, setTargetConn] = useState(id);
  const [targetDb, setTargetDb] = useState(-1);
  const [replace, setReplace] = useState<boolean | null>(null);
  // Null follows the version check — a rebuild for an older target, a payload
  // otherwise — and a click on either mode pins the operator's own choice.
  const [copyMode, setCopyMode] = useState<MigrationMode | null>(null);
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  // One delete at a time out of this panel: the run outlives it, so a second
  // click must not start a second walk over the same rows.
  const firing = useRef(false);
  // Bring the confirmation into view when the card is shorter than its
  // content, so the execute button is never left below the fold.
  const confirmRef = useRef<HTMLDivElement | null>(null);

  const readOnly = profile.readOnly;
  // The head states the size of the selection in either form: a name list, or a
  // folder whose keys never left the index.
  const total = count;
  // Whether this selection can hand over names as they are. A folder ticked
  // whole carries none until they are read out; every action is still offered,
  // because the ones that need names read them at the click that needs them.
  const listed = selected.length > 0;

  // A change to anything the prompt describes retires it: the answer must never
  // land on a different selection, format or destination than the one it read.
  useEffect(() => {
    setConfirm(null);
  }, [section, total, format, ttlDraft, transferOp, targetConn, targetDb, replace, copyMode]);

  useEffect(() => {
    if (confirm) {
      confirmRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [confirm]);

  // The group whose action is waiting on that read, so only the button that
  // asked to wait says so instead of the whole panel.
  const [pending, setPending] = useState<BatchSection | null>(null);
  // The rename pane is inline, so its names have to be ready before it mounts
  // rather than when a button is pressed. A listed selection already has them.
  useEffect(() => {
    if (section !== 'rename' || listed) {
      return;
    }
    setPending('rename');
    void fillNames(id, currentDb)
      .catch((error: unknown) => pushToast('error', toIpcError(error).message))
      .finally(() => setPending(null));
  }, [section, listed, id, currentDb, fillNames, pushToast]);
  const seconds = Number.parseInt(ttlDraft, 10);
  const canTtl = ttlDraft.trim() !== '' && Number.isFinite(seconds) && seconds > 0;
  // Only a live connection can take keys: the backend opens both ends before
  // the job exists. The source is in the list too, so the operator sees the
  // full picture rather than inferring it from an absence.
  const profiles = useConnectionStore((state) => state.profiles);
  const runtimes = useConnectionStore((state) => state.runtimes);
  const live = profiles.filter((item) => runtimes[item.id] !== undefined);
  // Across connections only a copy is possible: a move would have to take each
  // key off the source once the destination accepted it, so a stop halfway
  // would leave the two sides disagreeing about where those keys live.
  const across = targetConn !== id;
  const sourceVersion = runtimes[id]?.serverVersion ?? null;
  const targetVersion = across ? (runtimes[targetConn]?.serverVersion ?? null) : sourceVersion;
  const versionRisk = across ? versionVerdict(sourceVersion, targetVersion) : 'ok';
  // A payload from a newer server is refused by an older one, so that choice is
  // blocked rather than merely warned about: the run would move nothing.
  const tooOld = versionRisk === 'tooOld';
  const transferMode: MigrationMode = tooOld ? 'rebuild' : (copyMode ?? 'payload');
  // A connection numbers its own databases, and a cluster has one keyspace.
  const targetDatabases = across
    ? Math.max(1, Math.min(runtimes[targetConn]?.databases ?? 1, 256))
    : databases;
  const landsElsewhere = across || targetDb !== currentDb;
  const canTransfer =
    transferOp !== null &&
    targetDb >= 0 &&
    targetDb < targetDatabases &&
    landsElsewhere &&
    replace !== null;
  // Progressive disclosure: each transfer step only appears once the previous
  // one has been answered, so the operator is never shown an irrelevant choice.
  const showTarget = transferOp !== null;
  const showConflict = showTarget && targetDb >= 0 && landsElsewhere;

  // Refresh the type histogram whenever the selection changes; a request token
  // drops stale replies so rapid re-ticking can't flash out-of-date counts.
  const token = useRef(0);
  useEffect(() => {
    if (selected.length === 0 || selected.length > HISTOGRAM_MAX) {
      setCounts(null);
      return;
    }
    const current = ++token.current;
    const timer = window.setTimeout(() => {
      void api
        .keysTypeCounts(id, currentDb, selected)
        .then((next) => {
          if (token.current === current) {
            setCounts(next);
          }
        })
        .catch(() => {
          if (token.current === current) {
            setCounts(null);
          }
        });
    }, HISTOGRAM_DELAY);
    return () => window.clearTimeout(timer);
  }, [selected, id, currentDb]);

  // The suggested name follows the selection's label and the chosen format
  // until the reader types a path of their own; after that it stays theirs.
  useEffect(() => {
    if (pathEdited) {
      return;
    }
    const name = keyArchiveName(label, currentDb, clock, format, profile.name);
    let alive = true;
    api
      .exportSuggestedPath(name)
      .then((suggested) => {
        if (alive) {
          setPath(suggested);
        }
      })
      .catch(() => {
        if (alive) {
          setPath(name);
        }
      });
    return () => {
      alive = false;
    };
  }, [pathEdited, label, currentDb, clock, format, profile.name]);

  /**
   * Delete the selection the way a tree node is deleted: a corner strip while
   * it runs, a row in the task centre from its first key, a stop that reaches
   * the loop, and a whole-database re-read once the last slice lands. The
   * backend job this used to be is gone: the loop lives here, so the list can
   * name, follow and stop it like any other run of this window.
   */
  async function onDelete() {
    if (firing.current) {
      return;
    }
    firing.current = true;
    const size = Math.max(total, 1);
    const quiet = deleteMode === 'quiet';
    const startedAt = Date.now();
    const taskId = useTaskStore.getState().begin({
      connectionId: id,
      db: currentDb,
      kind: 'delete',
      label: t('task.deleteLabel', { n: size.toLocaleString() }),
      total: size,
      quiet,
    });
    const task = useTaskStore.getState().run(taskId);
    // A run worth watching is listed from its first key; a quiet one has no
    // tally to hand over while it works, so it is filed once, at its end.
    const opened = quiet
      ? null
      : await openRun(
          {
            kind: 'delete',
            title: deleteRecord(size),
            detail: null,
            conn: id,
            db: currentDb,
            total: size,
            startedAt,
          },
          taskId,
        );
    const reporter: TaskRun = quiet
      ? unmeteredRun(task)
      : {
          stopped: () => task.stopped(),
          step: async (done, affected) => {
            await task.step(done, affected);
            stepRun(opened, done, affected, size);
          },
        };
    // The names are read out before the panel leaves: a folder ticked whole
    // keeps them in the index until this run asks for them.
    const running = useBatchStore.getState().deleteSelection(id, currentDb, reporter, quiet);
    onClose();
    try {
      const removed = await running;
      if (removed === null) {
        throw new Error(
          useKeyspaceStore.getState().conns[id]?.error ?? t('errors.serverError'),
        );
      }
      useTaskStore.getState().settle(taskId, {
        done: removed.length,
        affected: removed.length,
      });
      if (deleteAlsoSaved) {
        // A shelf that could not be cleaned is not the delete's failure: the
        // keys are gone either way, so the run still files as it ended.
        await useSavedKeysStore
          .getState()
          .removeForKeys(id, currentDb, removed)
          .catch((error: unknown) => pushToast('error', toIpcError(error).message));
      }
      await noteRun(taskId, opened, startedAt, size, removed.length, null);
    } catch (caught) {
      const message = toIpcError(caught).message;
      useTaskStore.getState().settle(taskId, { affected: 0, error: message });
      pushToast('error', message);
      await noteRun(taskId, opened, startedAt, size, 0, message);
    } finally {
      firing.current = false;
    }
  }

  /** How the task centre names this run: size, connection and database. */
  function deleteRecord(size: number): string {
    return t('task.deleteRecord', {
      n: size.toLocaleString(),
      conn: profile.name,
      db: currentDb,
    });
  }

  /**
   * File the run in the task centre and let the corner strip go once the list
   * holds it. A filing that fails keeps the strip, which still states the
   * result; it is not a second error on top of the delete's own.
   */
  async function noteRun(
    taskId: string,
    opened: string | null,
    startedAt: number,
    size: number,
    done: number,
    error: string | null,
  ) {
    try {
      await fileRun(
        {
          kind: 'delete',
          title: deleteRecord(size),
          detail: null,
          conn: id,
          db: currentDb,
          total: size,
          done,
          affected: done,
          status: error ? 'failed' : done >= size ? 'succeeded' : 'cancelled',
          startedAt,
          finishedAt: Date.now(),
          error,
        },
        taskId,
        opened,
      );
    } catch {
      // The delete already has its answer; an account that could not be filed
      // is not worth a second error on top of it.
    }
  }

  // The save panel is native and modal: the call hangs until it is answered, so
  // the button shows it is waiting rather than that the app stopped.
  async function onExport() {
    if (choosing) {
      return;
    }
    setChoosing(true);
    try {
      await startExport({
        connectionId: id,
        db: currentDb,
        keys: keysNow(),
        format,
        label,
        connectionName: profile.name,
        filterLabel: t('archive.filter'),
        path: path.trim() || null,
      });
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setChoosing(false);
    }
  }

  const breakdown = counts
    ? TYPE_ORDER.filter((type) => counts[type] > 0).map((type) => ({
        type,
        count: counts[type],
      }))
    : null;

  // The groups the selection can be acted on with. A folder ticked whole is a
  // prefix rather than a name list, and that is not a reason to hide an action:
  // export, transfer and rename read the names out when one of them is used.
  const tabs: Array<{ key: BatchSection; label: string }> = [
    { key: 'export', label: t('archive.exportGroup') },
  ];
  if (!readOnly) {
    tabs.push({ key: 'expiry', label: t('batch.expiry') });
    tabs.push({ key: 'transfer', label: t('batch.transfer') });
    tabs.push({ key: 'rename', label: t('batch.renameGroup') });
    tabs.push({ key: 'delete', label: t('batch.delete') });
  }
  // Whatever the panel last showed may be gone — a run emptied the selection, or
  // the profile is read-only — so the open group falls back to the first one.
  const open: BatchSection =
    section && tabs.some((tab) => tab.key === section) ? section : (tabs[0]?.key ?? 'export');

  // The basic edition keeps every action clickable and says what it can do.
  const limits = useEditionStore((state) => state.info?.limits ?? null);
  const basic = useEditionStore((state) => state.info?.edition === 'basic');
  const limitText = !basic || !limits ? null : (() => {
    switch (open) {
      case 'export':
        return limits.archiveExport > 0
          ? t('settings.licenseLimitArchiveExport', { count: limits.archiveExport })
          : null;
      case 'expiry':
        return t('settings.licenseLimitTtl', { count: limits.batchTtl });
      case 'transfer':
        return t('settings.licenseLimitCopyMove', { count: limits.batchCopyMove });
      case 'rename':
        return t('settings.licenseLimitRename', { count: limits.batchRename });
      case 'delete':
        return limits.maxBulkJobs > 1 ? null : t('settings.licenseLimitDelete');
    }
  })();
  // The names to hand an action that works key by key. Read from the store at
  // the moment of the click: a folder ticked whole has just been read out, so
  // the render that started the read still holds the empty list.
  const keysNow = () => useBatchStore.getState().selected[scope] ?? [];

  /**
   * Run an action that works name by name, reading out a folder that was ticked
   * whole first. The sweep stays on the selection, so a delete afterwards still
   * walks the server instead of shipping what was just read.
   */
  async function withNames(group: BatchSection, next: () => void | Promise<void>) {
    if (listed) {
      await next();
      return;
    }
    setPending(group);
    try {
      await fillNames(id, currentDb);
      await next();
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setPending(null);
    }
  }

  // Everything a run reports — the meter, the tally, how it ended — is the
  // corner window's, and the selection it ran over goes with it. A panel with
  // nothing selected has nothing to offer, so it leaves rather than standing
  // open on a second copy of the window.
  if (total === 0) {
    return null;
  }

  return (
    <div className="batch-bar" role="toolbar" aria-label={t('batch.title')}>
      <div className="batch-bar__head">
        <span className="batch-bar__count mono">{t('batch.selected', { n: total })}</span>
        {total > 0 ? (
          <button
            type="button"
            className="batch-bar__text"
            onClick={() => clearSelection(id, currentDb)}
          >
            {t('batch.clear')}
          </button>
        ) : null}
        <button
          type="button"
          className="batch-bar__close"
          onClick={onClose}
          aria-label={t('common.close')}
          title={t('common.close')}
        >
          <X size={14} />
        </button>
      </div>

      {total > 0 ? (
        <>
          {breakdown && breakdown.length > 0 ? (
            <div className="batch-bar__types" aria-label={t('batch.breakdownLabel')}>
              {breakdown.map(({ type, count: typed }) => (
                <span className={`batch-type mono value-type--${type}`} key={type}>
                  <span className="batch-type__name">{type}</span>
                  <span className="batch-type__count">{typed.toLocaleString()}</span>
                </span>
              ))}
            </div>
          ) : null}

          {tabs.length > 0 ? (
            <div className="batch-bar__split">
              <nav className="batch-bar__nav" role="tablist" aria-label={t('batch.title')}>
                {tabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={open === tab.key}
                    className={`batch-bar__tab${open === tab.key ? ' batch-bar__tab--on' : ''}${
                      tab.key === 'delete' ? ' batch-bar__tab--danger' : ''
                    }`}
                    onClick={() => setSection(tab.key)}
                  >
                    {tab.label}
                  </button>
                ))}
              </nav>

              <div
                className={`batch-bar__panel${confirm ? ' batch-bar__panel--confirming' : ''}`}
                role="tabpanel"
              >
                {open === 'export' ? (
                  <div className="batch-pane batch-pane--export">
                    <div className="batch-pane__lead">
                      <span className="batch-pane__note">{t('batch.exportHint')}</span>
                    </div>
                    <ExportFormatPicker value={format} onChange={setFormat} />
                    <SavePathField
                      value={path}
                      fileName={keyArchiveName(label, currentDb, clock, format, profile.name)}
                      disabled={choosing}
                      onChange={(next) => {
                        setPathEdited(true);
                        setPath(next);
                      }}
                    />
                    <div className="batch-pane__actions">
                      <Button
                        icon={<Download size={13} aria-hidden="true" />}
                        loading={choosing || pending === 'export'}
                        onClick={() =>
                          void withNames('export', () =>
                            ask(
                              t('batch.confirmExportCount', { n: total.toLocaleString() }),
                              () => void onExport(),
                            ),
                          )
                        }
                      >
                        {t('archive.exportRun', { n: total.toLocaleString() })}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {open === 'expiry' ? (
                  <div className="batch-pane">
                    <div className="batch-pane__lead">
                      <span className="batch-pane__note">{t('batch.expiryHint')}</span>
                    </div>
                    <div className="batch-pane__fields">
                      <Field label={t('value.ttlSeconds')}>
                        <div className="batch-ttl">
                          <div className="batch-chips">
                            {TTL_PRESETS.map(([preset, presetSeconds]) => (
                              <button
                                key={preset}
                                type="button"
                                className={`batch-chip${
                                  seconds === presetSeconds ? ' batch-chip--on' : ''
                                }`}
                                onClick={() => setTtlDraft(String(presetSeconds))}
                              >
                                {preset}
                              </button>
                            ))}
                          </div>
                          <Input
                            className="batch-field"
                            size="small"
                            type="number"
                            min={1}
                            value={ttlDraft}
                            placeholder={t('batch.ttlPlaceholder')}
                            suffix={<span className="batch-field__unit">{t('batch.seconds')}</span>}
                            onChange={(event) => setTtlDraft(event.target.value)}
                          />
                        </div>
                      </Field>
                    </div>
                    <div className="batch-pane__actions">
                      <Button
                        disabled={!canTtl}
                        onClick={() =>
                          ask(
                            t('batch.confirmTtlCount', { n: total.toLocaleString(), seconds }),
                            () => void run(id, currentDb, 'ttl', { ttlMs: seconds * 1000 }),
                          )
                        }
                      >
                        {t('batch.setTtl')}
                      </Button>
                      <Button
                        onClick={() =>
                          ask(t('batch.confirmPersistCount', { n: total.toLocaleString() }), () =>
                            void run(id, currentDb, 'persist'),
                          )
                        }
                      >
                        {t('value.persist')}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {open === 'transfer' ? (
                  <div className="batch-pane">
                    <div className="batch-pane__lead">
                      <span className="batch-pane__note">{t('batch.transferHint')}</span>
                    </div>
                    <div className="batch-pane__fields">
                      <Field label={t('batch.targetConn')}>
                        <Select
                          className="batch-field"
                          size="small"
                          ariaLabel={t('batch.targetConn')}
                          value={targetConn}
                          options={live.map((item) => ({ value: item.id, label: item.name }))}
                          onChange={(next) => {
                            // A database number means nothing on another server, so
                            // the pick is cleared rather than carried over — and a
                            // move cannot cross connections, so that choice goes
                            // with it rather than standing for a copy.
                            const picked = String(next);
                            setTargetConn(picked);
                            setTargetDb(-1);
                            setCopyMode(null);
                            if (picked !== id) {
                              setTransferOp((op) => (op === 'move' ? null : op));
                            }
                          }}
                        />
                      </Field>
                      <Field label={t('batch.transferAction')}>
                        <div
                          className="batch-segment"
                          role="group"
                          aria-label={t('batch.transferAction')}
                        >
                          <button
                            type="button"
                            className={`batch-segment__opt${
                              transferOp === 'copy' ? ' batch-segment__opt--on' : ''
                            }`}
                            aria-pressed={transferOp === 'copy'}
                            onClick={() => setTransferOp('copy')}
                          >
                            {t('batch.copy')}
                          </button>
                          <button
                            type="button"
                            className={`batch-segment__opt${
                              transferOp === 'move' ? ' batch-segment__opt--on' : ''
                            }`}
                            aria-pressed={transferOp === 'move'}
                            disabled={across}
                            title={across ? t('batch.acrossCopyOnly') : undefined}
                            onClick={() => setTransferOp('move')}
                          >
                            {t('batch.move')}
                          </button>
                        </div>
                      </Field>
                      {showTarget ? (
                        <Field label={t('batch.targetDb')}>
                          <Select
                            className="batch-field"
                            size="small"
                            ariaLabel={t('batch.targetDb')}
                            placeholder={t('batch.selectTarget')}
                            value={targetDb >= 0 ? targetDb : undefined}
                            options={Array.from({ length: targetDatabases }, (_, db) => ({
                              value: db,
                              label: String(db),
                              disabled: db === currentDb && !across,
                            }))}
                            onChange={(next) => setTargetDb(Number(next))}
                          />
                        </Field>
                      ) : null}
                      {across ? (
                        <Field label={t('batch.transferMode')}>
                          <div
                            className="batch-segment"
                            role="group"
                            aria-label={t('batch.transferMode')}
                          >
                            <button
                              type="button"
                              className={`batch-segment__opt${
                                transferMode === 'payload' ? ' batch-segment__opt--on' : ''
                              }`}
                              aria-pressed={transferMode === 'payload'}
                              disabled={tooOld}
                              title={tooOld ? t('batch.payloadBlocked') : undefined}
                              onClick={() => setCopyMode('payload')}
                            >
                              {t('batch.modePayload')}
                            </button>
                            <button
                              type="button"
                              className={`batch-segment__opt${
                                transferMode === 'rebuild' ? ' batch-segment__opt--on' : ''
                              }`}
                              aria-pressed={transferMode === 'rebuild'}
                              onClick={() => setCopyMode('rebuild')}
                            >
                              {t('batch.modeRebuild')}
                            </button>
                          </div>
                          {tooOld ? null : (
                            <p className="batch-version mono">
                              {sourceVersion ?? '—'}
                              <ArrowRight size={11} aria-hidden="true" />
                              {targetVersion ?? '—'}
                            </p>
                          )}
                          {tooOld ? (
                            <p
                              className="batch-pane__note batch-pane__note--warning"
                              role="alert"
                            >
                              <AlertTriangle size={12} aria-hidden="true" />
                              {t('batch.tooOld', {
                                source: sourceVersion ?? '—',
                                target: targetVersion ?? '—',
                              })}
                            </p>
                          ) : versionRisk === 'unknown' ? (
                            <p className="batch-pane__note">{t('batch.versionUnknown')}</p>
                          ) : null}
                          {transferMode === 'rebuild' ? (
                            <p className="batch-pane__note">{t('migrate.rebuildLimits')}</p>
                          ) : null}
                          {transferMode === 'rebuild' && (counts?.module ?? 0) > 0 ? (
                            <p className="batch-pane__note batch-pane__note--warning">
                              <AlertTriangle size={12} aria-hidden="true" />
                              {t('batch.rebuildModules', {
                                n: (counts?.module ?? 0).toLocaleString(),
                              })}
                            </p>
                          ) : null}
                        </Field>
                      ) : null}
                      {showConflict ? (
                        <Field label={t('batch.onConflict')}>
                          <span className="batch-conflict-hint">{t('batch.conflictHint')}</span>
                          <div
                            className="batch-segment"
                            role="group"
                            aria-label={t('batch.onConflict')}
                          >
                            <button
                              type="button"
                              className={`batch-segment__opt${
                                replace === true ? ' batch-segment__opt--on' : ''
                              }`}
                              aria-pressed={replace === true}
                              onClick={() => setReplace(true)}
                            >
                              {t('batch.overwrite')}
                            </button>
                            <button
                              type="button"
                              className={`batch-segment__opt${
                                replace === false ? ' batch-segment__opt--on' : ''
                              }`}
                              aria-pressed={replace === false}
                              onClick={() => setReplace(false)}
                            >
                              {t('batch.skipExisting')}
                            </button>
                          </div>
                        </Field>
                      ) : null}
                    </div>
                    {canTransfer ? (
                      <div className="batch-pane__actions">
                        <Button
                          loading={pending === 'transfer'}
                          onClick={() =>
                            void withNames('transfer', () => {
                              if (transferOp === null) {
                                return;
                              }
                              const op = transferOp;
                              const action = t(op === 'move' ? 'batch.move' : 'batch.copy');
                              const targetName =
                                live.find((item) => item.id === targetConn)?.name ?? targetConn;
                              ask(
                                transferMode === 'rebuild'
                                  ? t('batch.confirmTransferRebuild', {
                                      action,
                                      n: total.toLocaleString(),
                                      name: targetName,
                                      db: targetDb,
                                    })
                                  : t('batch.confirmTransferCount', {
                                      action,
                                      n: total.toLocaleString(),
                                      db: targetDb,
                                    }),
                                () =>
                                  void run(id, currentDb, op, {
                                    targetDb,
                                    targetConn,
                                    replace: replace === true,
                                    mode: transferMode,
                                  }),
                              );
                            })
                          }
                        >
                          {transferOp === 'move'
                            ? t('batch.moveTo', { db: targetDb })
                            : t('batch.copyTo', { db: targetDb })}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {open === 'rename' && listed ? (
                  <BatchRenamePane profile={profile} db={currentDb} keys={selected} onClose={onClose} />
                ) : null}

                {open === 'delete' ? (
                  <div className="batch-pane">
                    <div className="batch-pane__lead">
                      <span className="batch-pane__note">{t('batch.deleteHint')}</span>
                    </div>
                    <div className="batch-pane__fields">
                      <div className="batch-bar__danger">
                        {/* The count lives on its own line so a huge number can
                            never overflow the buttons, which stay fixed-width. */}
                        <p className="batch-danger__prompt">
                          {t('batch.confirmDeleteCount', { n: total.toLocaleString() })}
                        </p>
                        {/* How the run reports. Both delete exactly the same
                            keys; the quiet one hands back only its tally. */}
                        <div
                          className="batch-segment"
                          role="group"
                          aria-label={t('batch.deleteMode')}
                        >
                          <button
                            type="button"
                            className={`batch-segment__opt${
                              deleteMode === 'watch' ? ' batch-segment__opt--on' : ''
                            }`}
                            aria-pressed={deleteMode === 'watch'}
                            onClick={() => setDeleteMode('watch')}
                          >
                            {t('batch.modeWatch')}
                          </button>
                          <button
                            type="button"
                            className={`batch-segment__opt${
                              deleteMode === 'quiet' ? ' batch-segment__opt--on' : ''
                            }`}
                            aria-pressed={deleteMode === 'quiet'}
                            onClick={() => setDeleteMode('quiet')}
                          >
                            {t('batch.modeQuiet')}
                          </button>
                        </div>
                        <Checkbox
                          className="batch-danger__cleanup"
                          checked={deleteAlsoSaved}
                          onChange={(event) => setDeleteAlsoSaved(event.target.checked)}
                        >
                          {t('value.deleteAlsoSaved')}
                        </Checkbox>
                        <div className="batch-danger__actions">
                          <Button
                            variant="danger"
                            icon={<Trash2 size={13} aria-hidden="true" />}
                            onClick={() => void onDelete()}
                          >
                            {t('batch.delete')}
                          </Button>
                          <Button variant="secondary" onClick={onClose}>
                            {t('batch.cancel')}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}

                {confirm ? (
                  <div
                    ref={confirmRef}
                    className={`batch-bar__danger${
                      open === 'export' ? ' batch-bar__danger--export' : ''
                    }`}
                  >
                    <p className="batch-conflict-hint">{confirm.prompt}</p>
                    <div className="batch-danger__actions">
                      <Button
                        small
                        variant="primary"
                        onClick={() => {
                          const proceed = confirm.run;
                          setConfirm(null);
                          proceed();
                        }}
                      >
                        {t('batch.confirmExecute')}
                      </Button>
                      <Button small variant="secondary" onClick={() => setConfirm(null)}>
                        {t('batch.cancel')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {limitText ? (
            <div className="batch-bar__limit-row">
              <LicenseLimitNotice text={limitText} />
            </div>
          ) : null}
        </>
      ) : null}

    </div>
  );
}
