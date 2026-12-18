import {
  Check,
  ChevronLeft,
  Crosshair,
  Inbox,
  Info,
  Loader2,
  Plus,
  RotateCcw,
  Trash2,
  UserPlus,
  UserRound,
  Users,
} from 'lucide-react';
import { Checkbox, Input } from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { api, toIpcError } from '../lib/ipc';
import { formatStreamTime } from '../lib/stream';
import type {
  ConnectionProfile,
  IpcError,
  StreamConsumerInfo,
  StreamGroupInfo,
  StreamPendingEntry,
} from '../lib/types';
import { useToastStore } from '../store/toast';
import { CollectionBar } from './CollectionBar';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { Button, IconButton, Modal } from './ui';

interface StreamGroupsPanelProps {
  profile: ConnectionProfile;
  /** Database the inspected stream key lives in. */
  db: number;
  /** The stream key these consumer groups belong to. */
  keyName: string;
}

type Dialog = 'group' | 'consumer' | 'setId' | null;
type DeleteTarget = { kind: 'group' | 'consumer'; name: string } | null;
type PendingAction =
  | { kind: 'ack'; ids: string[] }
  | { kind: 'claim'; consumer: string; idle: number }
  | null;
interface ConsumerRow extends StreamConsumerInfo {
  ordinal: number;
}

/** Compact human rendering of a millisecond duration (idle / pending age). */
function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms} ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)} s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${Math.round(seconds % 60)}s`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** Idle time as `HH:MM:SS`, matching the compact clock the group grid uses. */
function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

/**
 * Consumer-group manager for one stream key, shown inside the value inspector.
 *
 * The view follows the same list-then-detail rhythm as the value grid: groups
 * are the first grid, opening one drills into its consumers behind a crumb, and
 * expanding a consumer reveals its pending messages. Creates and deletes live
 * in dialogs rather than inline bars. Every write is gated in Rust, so the
 * read-only profile hides the controls here as well as blocking the command.
 */
export function StreamGroupsPanel({ profile, db, keyName }: StreamGroupsPanelProps) {
  const { t, i18n } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const readOnly = profile.readOnly;

  const [groups, setGroups] = useState<StreamGroupInfo[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [consumers, setConsumers] = useState<StreamConsumerInfo[]>([]);
  const [pending, setPending] = useState<StreamPendingEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<IpcError | null>(null);
  const [busy, setBusy] = useState(false);

  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [checked, setChecked] = useState<string[]>([]);

  const [groupName, setGroupName] = useState('');
  const [startId, setStartId] = useState('$');
  const [mkstream, setMkstream] = useState(false);
  const [consumerName, setConsumerName] = useState('');
  const [cursorId, setCursorId] = useState('$');
  const [claimConsumer, setClaimConsumer] = useState('');
  const [claimIdle, setClaimIdle] = useState('60000');

  const loadGroups = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await api.streamGroups(profile.id, db, keyName);
      setGroups(rows);
      setError(null);
      setSelected((current) =>
        current && rows.some((row) => row.name === current) ? current : null,
      );
    } catch (cause) {
      setError(toIpcError(cause));
    } finally {
      setLoading(false);
    }
  }, [profile.id, db, keyName]);

  const loadDetail = useCallback(
    async (group: string) => {
      try {
        const [consumerRows, pendingRows] = await Promise.all([
          api.streamConsumers(profile.id, db, keyName, group),
          api.streamPending(profile.id, db, keyName, group),
        ]);
        setConsumers(consumerRows);
        setPending(pendingRows);
      } catch (cause) {
        pushToast('error', toIpcError(cause).message);
      }
    },
    [profile.id, db, keyName, pushToast],
  );

  useEffect(() => {
    void loadGroups();
  }, [loadGroups]);

  useEffect(() => {
    if (selected) {
      void loadDetail(selected);
    } else {
      setConsumers([]);
      setPending([]);
    }
    setExpanded(null);
    setChecked([]);
    setSearch('');
  }, [selected, loadDetail]);

  function refresh() {
    void loadGroups().then(() => {
      if (selected) {
        void loadDetail(selected);
      }
    });
  }

  const runWrite = useCallback(
    async (action: () => Promise<unknown>, doneMessage: string) => {
      setBusy(true);
      try {
        await action();
        pushToast('success', doneMessage);
        await loadGroups();
        if (selected) {
          await loadDetail(selected);
        }
        return true;
      } catch (cause) {
        pushToast('error', toIpcError(cause).message);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [pushToast, loadGroups, loadDetail, selected],
  );

  const needle = search.trim().toLocaleLowerCase();

  const filteredGroups = useMemo(
    () =>
      needle
        ? groups.filter((row) =>
            `${row.name} ${row.lastDeliveredId}`.toLocaleLowerCase().includes(needle),
          )
        : groups,
    [groups, needle],
  );

  const consumerRows = useMemo<ConsumerRow[]>(
    () => consumers.map((row, index) => ({ ...row, ordinal: index + 1 })),
    [consumers],
  );

  const filteredConsumers = useMemo(
    () => (needle ? consumerRows.filter((row) => row.name.toLocaleLowerCase().includes(needle)) : consumerRows),
    [consumerRows, needle],
  );

  const formatTime = useCallback(
    (unixMs: number) =>
      new Date(unixMs).toLocaleString(i18n.language, {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    [i18n.language],
  );

  const groupColumns = useMemo<TableColumn<StreamGroupInfo>[]>(
    () => [
      { id: 'name', header: t('stream.colGroup'), size: 220, render: (row) => row.name },
      {
        id: 'consumers',
        header: t('stream.colConsumers'),
        size: 110,
        render: (row) => String(row.consumers),
      },
      {
        id: 'pending',
        header: t('stream.colPending'),
        size: 110,
        render: (row) => String(row.pending),
      },
      {
        id: 'last',
        header: t('stream.colLastId'),
        size: 220,
        render: (row) => row.lastDeliveredId,
      },
      {
        id: 'lastTime',
        header: t('stream.colLastTime'),
        size: 200,
        render: (row) => formatStreamTime(row.lastDeliveredId) || '—',
      },
      {
        id: 'lag',
        header: t('stream.colLag'),
        size: 110,
        render: (row) => (row.lag === null ? '—' : String(row.lag)),
      },
    ],
    [t],
  );

  const groupActions = useMemo(
    () => ({
      size: 76,
      render: (row: StreamGroupInfo) => (
        <>
          <IconButton
            label={t('stream.viewConsumers')}
            onClick={() => setSelected(row.name)}
          >
            <Users size={13} aria-hidden="true" />
          </IconButton>
          {!readOnly ? (
            <IconButton
              label={t('stream.destroy')}
              onClick={() => setDeleteTarget({ kind: 'group', name: row.name })}
            >
              <Trash2 size={13} aria-hidden="true" />
            </IconButton>
          ) : null}
        </>
      ),
    }),
    [readOnly, t],
  );

  const consumerColumns = useMemo<TableColumn<ConsumerRow>[]>(
    () => [
      {
        id: 'ordinal',
        header: t('stream.colOrdinal'),
        size: 56,
        render: (row) => String(row.ordinal),
      },
      {
        id: 'name',
        header: t('stream.colConsumer'),
        size: 220,
        render: (row) => row.name,
      },
      {
        id: 'pending',
        header: t('stream.colPending'),
        size: 110,
        render: (row) => String(row.pending),
      },
      {
        id: 'idle',
        header: t('stream.colIdle'),
        size: 140,
        render: (row) => formatElapsed(row.idleMs),
      },
      {
        id: 'inactive',
        header: t('stream.colInactive'),
        size: 140,
        render: (row) => (row.inactiveMs === null ? '—' : formatDuration(row.inactiveMs)),
      },
    ],
    [t],
  );

  const consumerActions = useMemo(
    () => ({
      size: 76,
      render: (row: ConsumerRow) => (
        <>
          <IconButton
            label={t('stream.viewPending')}
            onClick={() => setExpanded((current) => (current === row.name ? null : row.name))}
          >
            <Inbox size={13} aria-hidden="true" />
          </IconButton>
          {!readOnly ? (
            <IconButton
              label={t('stream.consumerDelete')}
              onClick={() => setDeleteTarget({ kind: 'consumer', name: row.name })}
            >
              <Trash2 size={13} aria-hidden="true" />
            </IconButton>
          ) : null}
        </>
      ),
    }),
    [readOnly, t],
  );

  function pendingOf(consumer: string) {
    return pending.filter((row) => row.consumer === consumer);
  }

  function toggleCheck(id: string) {
    setChecked((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }

  function toggleAllFor(consumer: string) {
    const ids = pendingOf(consumer).map((row) => row.id);
    setChecked((current) =>
      ids.every((id) => current.includes(id))
        ? current.filter((id) => !ids.includes(id))
        : [...new Set([...current, ...ids])],
    );
  }

  function renderPending(consumer: ConsumerRow): ReactNode {
    const rows = pendingOf(consumer.name);
    return (
      <div className="sg-pending">
        <div className="sg-pending__head">
          <h3 className="sg-pending__title">{t('stream.pendingTitle')}</h3>
          <span className="server-panel__count">{rows.length}</span>
          {!readOnly ? (
            <div className="sg-pending__tools">
              <Button
                variant="secondary"
                small
                disabled={busy || checked.length === 0}
                icon={<Check size={13} aria-hidden="true" />}
                onClick={() => setPendingAction({ kind: 'ack', ids: [...checked] })}
              >
                {t('stream.ack')}
              </Button>
              <Input
                size="small"
                value={claimConsumer}
                placeholder={t('stream.claimConsumer')}
                spellCheck={false}
                onChange={(event) => setClaimConsumer(event.target.value)}
              />
              <Input
                className="sg-pending__idle"
                size="small"
                type="number"
                min={0}
                value={claimIdle}
                placeholder="60000"
                onChange={(event) => setClaimIdle(event.target.value)}
              />
              <Button
                variant="ghost"
                small
                disabled={busy || claimConsumer.trim() === '' || Number(claimIdle) < 0}
                onClick={() =>
                  setPendingAction({
                    kind: 'claim',
                    consumer: claimConsumer.trim(),
                    idle: Number(claimIdle) || 0,
                  })
                }
              >
                {t('stream.claim')}
              </Button>
            </div>
          ) : null}
        </div>
        {!readOnly ? (
          <p className="sg-pending__hint">
            <Info size={13} aria-hidden="true" />
            <span>{t('stream.pendingHint')}</span>
          </p>
        ) : null}
        {rows.length === 0 ? (
          <p className="server-panel__empty">{t('stream.pendingEmpty')}</p>
        ) : (
          <div className="server-table-wrap">
            <table className="server-table sg-pending__table">
              <thead>
                <tr>
                  {!readOnly ? (
                    <th className="stream-groups__check">
                      <Checkbox
                        checked={rows.length > 0 && rows.every((row) => checked.includes(row.id))}
                        aria-label={t('table.selectAll')}
                        onChange={() => toggleAllFor(consumer.name)}
                      />
                    </th>
                  ) : null}
                  <th>id</th>
                  <th>time</th>
                  <th>count</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    {!readOnly ? (
                      <td className="stream-groups__check">
                        <Checkbox
                          checked={checked.includes(row.id)}
                          aria-label={row.id}
                          onClick={(event) => event.stopPropagation()}
                          onChange={() => toggleCheck(row.id)}
                        />
                      </td>
                    ) : null}
                    <td className="mono">{row.id}</td>
                    <td className="mono">{formatTime(row.deliveryTimeMs)}</td>
                    <td className="mono server-table__num">{row.deliveryCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  const canSaveGroup = !busy && groupName.trim() !== '';
  const canSaveConsumer = !busy && consumerName.trim() !== '' && selected !== null;
  const canSaveCursor = !busy && cursorId.trim() !== '' && selected !== null;

  function saveGroup() {
    const name = groupName.trim();
    if (!name || busy) {
      return;
    }
    void runWrite(
      () =>
        api.streamGroupCreate(
          profile.id,
          db,
          keyName,
          name,
          startId.trim() || '$',
          mkstream,
        ),
      t('stream.createDone'),
    ).then((ok) => {
      if (!ok) {
        return;
      }
      setDialog(null);
      setGroupName('');
      setStartId('$');
      setMkstream(false);
    });
  }

  function saveConsumer() {
    const name = consumerName.trim();
    if (!name || !selected || busy) {
      return;
    }
    void runWrite(
      () => api.streamCreateConsumer(profile.id, db, keyName, selected, name),
      t('stream.consumerDone'),
    ).then((ok) => {
      if (!ok) {
        return;
      }
      setDialog(null);
      setConsumerName('');
    });
  }

  function saveCursor() {
    const id = cursorId.trim();
    if (!id || !selected || busy) {
      return;
    }
    void runWrite(
      () => api.streamGroupSetId(profile.id, db, keyName, selected, id),
      t('stream.setIdDone'),
    ).then((ok) => {
      if (ok) {
        setDialog(null);
      }
    });
  }

  function confirmDelete() {
    const target = deleteTarget;
    if (!target || busy) {
      return;
    }
    setBusy(true);
    void (async () => {
      try {
        if (target.kind === 'group') {
          await api.streamGroupDestroy(profile.id, db, keyName, target.name);
          setSelected(null);
          pushToast('success', t('stream.destroyDone'));
          await loadGroups();
        } else if (selected) {
          await api.streamDeleteConsumer(profile.id, db, keyName, selected, target.name);
          pushToast('success', t('stream.consumerDeleteDone'));
          await loadGroups();
          await loadDetail(selected);
        }
        setDeleteTarget(null);
      } catch (cause) {
        pushToast('error', toIpcError(cause).message);
      } finally {
        setBusy(false);
      }
    })();
  }

  function confirmPendingAction() {
    const action = pendingAction;
    if (!action || !selected || busy) {
      return;
    }
    setBusy(true);
    void (async () => {
      try {
        if (action.kind === 'ack') {
          await api.streamAck(profile.id, db, keyName, selected, action.ids);
          setChecked([]);
          pushToast('success', t('stream.ackDone'));
        } else {
          await api.streamAutoClaim(
            profile.id,
            db,
            keyName,
            selected,
            action.consumer,
            action.idle,
          );
          setClaimConsumer('');
          pushToast('success', t('stream.claimDone'));
        }
        await loadGroups();
        await loadDetail(selected);
        setPendingAction(null);
      } catch (cause) {
        pushToast('error', toIpcError(cause).message);
      } finally {
        setBusy(false);
      }
    })();
  }

  return (
    <div className="collection">
      {error ? <p className="stream-groups__error">{error.message}</p> : null}

      {selected ? (
        <>
          <CollectionBar
            lead={
              <div className="sg-crumbs">
                <button
                  type="button"
                  className="sg-crumbs__back"
                  onClick={() => setSelected(null)}
                >
                  <ChevronLeft size={13} aria-hidden="true" />
                  {t('stream.backGroups')}
                </button>
                <span className="sg-crumbs__slash" aria-hidden="true">
                  /
                </span>
                <span className="sg-crumbs__name mono">{selected}</span>
              </div>
            }
            search={search}
            onSearch={setSearch}
            matched={needle ? filteredConsumers.length : null}
            total={consumerRows.length}
            readOnly={readOnly}
            trail={
              <>
                <IconButton label={t('stream.refresh')} onClick={refresh}>
                  <RotateCcw size={13} aria-hidden="true" />
                </IconButton>
                {!readOnly ? (
                  <IconButton
                    label={t('stream.setId')}
                    onClick={() => {
                      setCursorId('$');
                      setDialog('setId');
                    }}
                  >
                    <Crosshair size={13} aria-hidden="true" />
                  </IconButton>
                ) : null}
                {!readOnly ? (
                  <Button
                    small
                    icon={<UserPlus size={13} aria-hidden="true" />}
                    onClick={() => {
                      setConsumerName('');
                      setDialog('consumer');
                    }}
                  >
                    {t('stream.consumerCreate')}
                  </Button>
                ) : null}
              </>
            }
            paging={false}
            page={1}
            pageCount={1}
            onPage={() => {}}
          />
          <div className="collection__main">
            {loading && consumers.length === 0 ? (
              <div className="sg-loading">
                <Loader2 size={16} className="spin" aria-hidden="true" />
              </div>
            ) : consumers.length === 0 ? (
              <div className="module__empty sg-empty">
                <UserRound size={22} aria-hidden="true" />
                <h2 className="module__empty-title">{t('stream.consumersEmpty')}</h2>
                <p className="module__empty-body">{t('stream.consumersEmptyBody')}</p>
              </div>
            ) : (
              <CollectionTable
                rows={filteredConsumers}
                columns={consumerColumns}
                getRowId={(row) => row.name}
                selectedId={expanded}
                onSelect={(name) => setExpanded((current) => (current === name ? null : name))}
                actions={consumerActions}
                detail={{ expandedId: expanded, render: renderPending }}
              />
            )}
          </div>
        </>
      ) : (
        <>
          <CollectionBar
            search={search}
            onSearch={setSearch}
            matched={needle ? filteredGroups.length : null}
            total={groups.length}
            readOnly={readOnly}
            trail={
              <>
                <IconButton label={t('stream.refresh')} onClick={refresh}>
                  <RotateCcw size={13} aria-hidden="true" />
                </IconButton>
                {!readOnly ? (
                  <Button
                    small
                    icon={<Plus size={13} aria-hidden="true" />}
                    onClick={() => {
                      setGroupName('');
                      setStartId('$');
                      setMkstream(false);
                      setDialog('group');
                    }}
                  >
                    {t('stream.createGroup')}
                  </Button>
                ) : null}
              </>
            }
            paging={false}
            page={1}
            pageCount={1}
            onPage={() => {}}
          />
          <div className="collection__main">
            {loading && groups.length === 0 ? (
              <div className="sg-loading">
                <Loader2 size={16} className="spin" aria-hidden="true" />
              </div>
            ) : groups.length === 0 ? (
              <div className="module__empty sg-empty">
                <Users size={22} aria-hidden="true" />
                <h2 className="module__empty-title">{t('stream.groupsEmpty')}</h2>
                <p className="module__empty-body">{t('stream.groupsEmptyBody')}</p>
                {!readOnly ? (
                  <Button
                    variant="primary"
                    icon={<Plus size={14} aria-hidden="true" />}
                    onClick={() => {
                      setGroupName('');
                      setStartId('$');
                      setMkstream(false);
                      setDialog('group');
                    }}
                  >
                    {t('stream.createGroup')}
                  </Button>
                ) : null}
              </div>
            ) : (
              <CollectionTable
                rows={filteredGroups}
                columns={groupColumns}
                getRowId={(row) => row.name}
                selectedId={null}
                onSelect={setSelected}
                actions={groupActions}
              />
            )}
          </div>
        </>
      )}

      <Modal
        open={dialog === 'group'}
        onClose={() => setDialog(null)}
        labelledBy="sg-new-group-title"
        width={440}
      >
        <div className="modal__panel modal__panel--compact">
          <header className="modal__head">
            <h2 className="modal__title" id="sg-new-group-title">
              {t('stream.createGroup')}
            </h2>
          </header>
          <div className="modal__body">
            <div className="sg-dialog__key">
              <span className="sg-dialog__key-type">{t('stream.typeLabel')}</span>
              <span className="mono">{keyName}</span>
            </div>
            <label className="sg-dialog__label" htmlFor="sg-group-name">
              {t('stream.groupName')}
            </label>
            <Input
              id="sg-group-name"
              className="mono"
              value={groupName}
              spellCheck={false}
              data-autofocus
              onChange={(event) => setGroupName(event.target.value)}
              onPressEnter={() => canSaveGroup && saveGroup()}
            />
            <label className="sg-dialog__label" htmlFor="sg-group-start">
              {t('stream.startId')}
            </label>
            <Input
              id="sg-group-start"
              className="mono"
              value={startId}
              placeholder="$"
              spellCheck={false}
              onChange={(event) => setStartId(event.target.value)}
              onPressEnter={() => canSaveGroup && saveGroup()}
            />
            <Checkbox
              className="sg-dialog__check"
              checked={mkstream}
              onChange={(event) => setMkstream(event.target.checked)}
            >
              {t('stream.mkstream')}
            </Checkbox>
          </div>
          <footer className="modal__foot">
            <div className="modal__foot-spacer" />
            <Button variant="ghost" onClick={() => setDialog(null)}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" disabled={!canSaveGroup} onClick={saveGroup}>
              {t('value.save')}
            </Button>
          </footer>
        </div>
      </Modal>

      <Modal
        open={dialog === 'consumer'}
        onClose={() => setDialog(null)}
        labelledBy="sg-new-consumer-title"
        width={440}
      >
        <div className="modal__panel modal__panel--compact">
          <header className="modal__head">
            <h2 className="modal__title" id="sg-new-consumer-title">
              {t('stream.consumerCreate')}
            </h2>
          </header>
          <div className="modal__body">
            <div className="sg-dialog__key">
              <span className="sg-dialog__key-type">{t('stream.typeLabel')}</span>
              <span className="mono">{keyName}</span>
            </div>
            <label className="sg-dialog__label" htmlFor="sg-consumer-group">
              {t('stream.groupName')}
            </label>
            <Input id="sg-consumer-group" className="mono" value={selected ?? ''} disabled />
            <label className="sg-dialog__label" htmlFor="sg-consumer-name">
              {t('stream.consumerName')}
            </label>
            <Input
              id="sg-consumer-name"
              className="mono"
              value={consumerName}
              spellCheck={false}
              data-autofocus
              onChange={(event) => setConsumerName(event.target.value)}
              onPressEnter={() => canSaveConsumer && saveConsumer()}
            />
          </div>
          <footer className="modal__foot">
            <div className="modal__foot-spacer" />
            <Button variant="ghost" onClick={() => setDialog(null)}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" disabled={!canSaveConsumer} onClick={saveConsumer}>
              {t('value.save')}
            </Button>
          </footer>
        </div>
      </Modal>

      <Modal
        open={dialog === 'setId'}
        onClose={() => setDialog(null)}
        labelledBy="sg-set-id-title"
        width={440}
      >
        <div className="modal__panel modal__panel--compact">
          <header className="modal__head">
            <h2 className="modal__title" id="sg-set-id-title">
              {t('stream.setId')}
            </h2>
          </header>
          <div className="modal__body">
            <div className="sg-dialog__key">
              <span className="sg-dialog__key-type">{t('stream.typeLabel')}</span>
              <span className="mono">{keyName}</span>
            </div>
            <label className="sg-dialog__label" htmlFor="sg-cursor-group">
              {t('stream.groupName')}
            </label>
            <Input id="sg-cursor-group" className="mono" value={selected ?? ''} disabled />
            <label className="sg-dialog__label" htmlFor="sg-cursor-id">
              {t('stream.setIdPlaceholder')}
            </label>
            <Input
              id="sg-cursor-id"
              className="mono"
              value={cursorId}
              placeholder="$"
              spellCheck={false}
              data-autofocus
              onChange={(event) => setCursorId(event.target.value)}
              onPressEnter={() => canSaveCursor && saveCursor()}
            />
          </div>
          <footer className="modal__foot">
            <div className="modal__foot-spacer" />
            <Button variant="ghost" onClick={() => setDialog(null)}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" disabled={!canSaveCursor} onClick={saveCursor}>
              {t('value.save')}
            </Button>
          </footer>
        </div>
      </Modal>

      <Modal
        open={pendingAction !== null}
        onClose={() => {
          if (!busy) {
            setPendingAction(null);
          }
        }}
        labelledBy="sg-pending-action-title"
        width={440}
      >
        <div className="modal__panel modal__panel--compact">
          <header className="modal__head">
            <h2 className="modal__title" id="sg-pending-action-title">
              {pendingAction?.kind === 'ack'
                ? t('stream.ackConfirmTitle')
                : t('stream.claimConfirmTitle')}
            </h2>
            <p className="modal__subtitle">
              {pendingAction?.kind === 'ack'
                ? t('stream.ackConfirmBody', { count: pendingAction.ids.length })
                : pendingAction
                  ? t('stream.claimConfirmBody', {
                      consumer: pendingAction.consumer,
                      idle: pendingAction.idle,
                    })
                  : null}
            </p>
          </header>
          <footer className="modal__foot">
            <Button variant="ghost" disabled={busy} onClick={() => setPendingAction(null)}>
              {t('common.cancel')}
            </Button>
            <div className="modal__foot-spacer" />
            <Button variant="danger" loading={busy} onClick={confirmPendingAction}>
              {pendingAction?.kind === 'ack' ? t('stream.ack') : t('stream.claim')}
            </Button>
          </footer>
        </div>
      </Modal>

      <Modal
        open={deleteTarget !== null}
        onClose={() => {
          if (!busy) {
            setDeleteTarget(null);
          }
        }}
        labelledBy="sg-delete-title"
        width={440}
      >
        <div className="modal__panel modal__panel--compact">
          <header className="modal__head">
            <h2 className="modal__title" id="sg-delete-title">
              {deleteTarget?.kind === 'consumer'
                ? t('stream.consumerDelete')
                : t('stream.destroy')}
            </h2>
            <p className="modal__subtitle">
              {deleteTarget
                ? t(
                    deleteTarget.kind === 'consumer'
                      ? 'stream.consumerDeleteBody'
                      : 'stream.destroyBody',
                    { name: deleteTarget.name },
                  )
                : null}
            </p>
          </header>
          <footer className="modal__foot">
            <div className="modal__foot-spacer" />
            <Button variant="ghost" disabled={busy} onClick={() => setDeleteTarget(null)}>
              {t('common.cancel')}
            </Button>
            <Button variant="danger" loading={busy} onClick={confirmDelete}>
              {t('stream.destroyConfirm')}
            </Button>
          </footer>
        </div>
      </Modal>
    </div>
  );
}
