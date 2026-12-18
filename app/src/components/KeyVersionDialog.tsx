import { Popconfirm } from 'antd';
import {
  Check,
  ChevronLeft,
  Expand,
  Eye,
  MessageSquare,
  Pencil,
  RotateCcw,
  Shrink,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { clampNote, formatBytes, shortenNote } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import type {
  KeyVersionRecord,
  KeyVersionSettings,
  ValueEnvelope,
  ValuePage,
} from '../lib/types';
import { useEditionStore } from '../store/edition';
import { useToastStore } from '../store/toast';
import { LicenseLimitNotice } from './LicenseLimitNotice';
import { isReadablePage, RdbValueView, useValueReading } from './RdbValueView';
import { ValueFormatControls } from './ValueFormatControls';
import { Button, IconButton, Modal, VersionBranchIcon } from './ui';

interface KeyVersionDialogProps {
  open: boolean;
  onClose: () => void;
  connectionId: string;
  db: number;
  /** Not named `key`: React keeps that prop for itself and never passes it on. */
  keyName: string;
  /** A compile-time tripwire: passing React's reserved prop must not compile. */
  key?: never;
  readOnly: boolean;
  /** The inspector reloads its value after a restore. */
  onRestored: () => void;
  /** The live value is the first stop on the timeline. */
  current?: ValueEnvelope | null;
}

interface VersionDetail {
  /** `null` is the value currently in Redis, not a saved snapshot. */
  version: KeyVersionRecord | null;
  label: string;
  page: ValuePage;
  size: number | null;
}

/** Notes are capped at 50 characters, previewed at 10. */
const NOTE_LIMIT = 50;
const NOTE_PREVIEW = 10;

/** A malformed or missing timestamp must not take the whole window down. */
function versionDate(createdAt: number): Date | null {
  const stamp = Number(createdAt);
  if (!Number.isFinite(stamp)) {
    return null;
  }
  const date = new Date(stamp);
  return Number.isFinite(date.getTime()) ? date : null;
}

function versionTime(created: Date | null, locale: string): string {
  if (!created) {
    return '—';
  }
  return `${created.toLocaleDateString(locale, {
    month: '2-digit',
    day: '2-digit',
  })} ${created.toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}

/**
 * Local snapshots taken before writes from this client. Redis has no value
 * history of its own; these rows live in the app database and the payload stays
 * there until the operator asks to see one version back.
 */
export function KeyVersionDialog({
  open,
  onClose,
  connectionId,
  db,
  keyName,
  readOnly,
  onRestored,
  current,
}: KeyVersionDialogProps) {
  const { t, i18n } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const versionHistoryLimited = useEditionStore((state) => {
    const info = state.info;
    return info !== null && !info.capabilities.versionHistory;
  });
  const [versions, setVersions] = useState<KeyVersionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [detail, setDetail] = useState<VersionDetail | null>(null);
  const [retention, setRetention] = useState<KeyVersionSettings | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingNote, setEditingNote] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [fullscreen, setFullscreen] = useState(false);
  const reading = useValueReading(detail?.version?.id ?? '__current__', detail?.page ?? null);

  const load = useCallback(async () => {
    if (!open) {
      return;
    }
    setLoading(true);
    try {
      setVersions(await api.keyVersionList(connectionId, db, keyName));
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setLoading(false);
    }
  }, [open, connectionId, db, keyName, pushToast]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!open) {
      return;
    }
    api
      .keyVersionSettingsGet()
      .then(setRetention)
      .catch(() => setRetention(null));
  }, [open]);

  // A dialog reopened on another key must not show the previous key's payload.
  useEffect(() => {
    if (!open) {
      setDetail(null);
      setSelectedId(null);
      setFullscreen(false);
    }
  }, [open, connectionId, db, keyName]);

  async function openVersion(version: KeyVersionRecord, label: string) {
    setBusy(version.id);
    try {
      const value = await api.keyVersionDetail(connectionId, db, version.id);
      // A string page reports the value's own length; `key.bytes` is the RDB
      // payload size and can be far smaller when Redis stored it compressed.
      const size = value.page.kind === 'string' ? value.page.totalBytes : value.key.bytes;
      setDetail({ version, label, page: value.page, size });
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setBusy(null);
    }
  }

  function startNoteEdit(version: KeyVersionRecord) {
    setSelectedId(version.id);
    setEditingNote(version.id);
    setNoteDraft(version.note);
  }

  function cancelNoteEdit() {
    setEditingNote(null);
    setNoteDraft('');
  }

  async function saveNote(version: KeyVersionRecord) {
    const note = clampNote(noteDraft, NOTE_LIMIT);
    setBusy(version.id);
    try {
      const updated = await api.keyVersionSetNote(connectionId, db, version.id, note);
      setVersions((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      cancelNoteEdit();
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setBusy(null);
    }
  }

  function openCurrent() {
    if (!current) {
      return;
    }
    setDetail({
      version: null,
      label: t('value.versionCurrent'),
      page: current.page,
      size: current.totalBytes ?? null,
    });
  }

  async function restore(version: KeyVersionRecord) {
    setBusy(version.id);
    try {
      await api.keyVersionRestore(connectionId, db, version.id);
      pushToast('success', t('value.versionRestored'));
      setDetail(null);
      onRestored();
      await load();
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setBusy(null);
    }
  }

  async function clear() {
    setBusy('clear');
    try {
      const count = await api.keyVersionClear(connectionId, db, keyName);
      pushToast('success', t('value.versionCleared', { count }));
      setDetail(null);
      await load();
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setBusy(null);
    }
  }

  const restoreTarget = detail?.version ?? null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      labelledBy="key-version-title"
      className={[
        'key-versions-modal',
        detail ? 'key-versions-modal--detail' : '',
        fullscreen ? 'key-versions-modal--fullscreen' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="modal__panel key-versions">
        <header className="modal__head">
          <div className="modal__head-row">
            {detail ? (
              <IconButton
                className="key-versions__back"
                label={t('value.versionBack')}
                onClick={() => setDetail(null)}
              >
                <ChevronLeft size={16} />
              </IconButton>
            ) : (
              <span className="modal__icon">
                <VersionBranchIcon size={16} aria-hidden="true" />
              </span>
            )}
            <div>
              <div className="key-versions__title-row">
                <h2 id="key-version-title" className="modal__title">
                  {detail ? detail.label : t('value.versionHistory')}
                </h2>
                {!detail && retention && !retention.unlimited ? (
                  <span className="key-versions__head-meta mono">
                    {t('value.versionLimit', { count: retention.maxVersions })}
                  </span>
                ) : null}
              </div>
              <p className="modal__subtitle mono">{keyName}</p>
            </div>
            <IconButton
              className="key-versions__fullscreen"
              label={fullscreen ? t('common.exitFullscreen') : t('common.fullscreen')}
              onClick={() => setFullscreen((value) => !value)}
            >
              {fullscreen ? <Shrink size={14} /> : <Expand size={14} />}
            </IconButton>
          </div>
        </header>

        {detail ? (
          <div className="modal__body key-versions__detail">
            {versionHistoryLimited ? (
              <div className="key-versions__limit">
                <LicenseLimitNotice text={t('settings.licenseLimitVersionHistory')} />
              </div>
            ) : null}
            <div className="key-versions__detail-meta">
              <span className="key-versions__tag mono">{detail.page.kind}</span>
              {detail.size !== null ? <span className="mono">{formatBytes(detail.size)}</span> : null}
            </div>
            {isReadablePage(detail.page) ? (
              <>
                <div className="key-versions__detail-view">
                  <RdbValueView page={detail.page} reading={reading} keyName={keyName} />
                </div>
                <ValueFormatControls
                  decoderId={reading.decoderId}
                  viewerFormat={reading.viewer}
                  locked={false}
                  onDecoderChange={reading.changeDecoder}
                  onViewerChange={reading.changeViewer}
                />
              </>
            ) : (
              <p className="key-versions__empty">{t('value.versionDetailUnsupported')}</p>
            )}
          </div>
        ) : (
          <div className="modal__body key-versions__body">
            {versionHistoryLimited ? (
              <div className="key-versions__limit">
                <LicenseLimitNotice text={t('settings.licenseLimitVersionHistory')} />
              </div>
            ) : null}
            {current && versions.length > 0 ? (
              <div className="key-versions__current">
                <span className="key-versions__time" aria-hidden="true" />
                <span className="key-versions__rail key-versions__rail--current" aria-hidden="true">
                  <span className="key-versions__dot" />
                </span>
                <div className="key-versions__card">
                  <div className="key-versions__card-head">
                    <span className="key-versions__version">{t('value.versionCurrent')}</span>
                    <span className="key-versions__tag mono">{current.keyType}</span>
                    {current.totalBytes !== null && current.totalBytes !== undefined ? (
                      <span className="mono">{formatBytes(current.totalBytes)}</span>
                    ) : null}
                  </div>
                  <div className="key-versions__card-line">
                    <p className="key-versions__desc">{t('value.versionCurrentHint')}</p>
                    <div className="key-versions__actions key-versions__actions--always">
                      <Button variant="ghost" small icon={<Eye size={13} />} onClick={openCurrent}>
                        {t('value.versionView')}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {loading ? (
              <p className="key-versions__empty">{t('common.saving')}</p>
            ) : versions.length === 0 ? (
              <p className="key-versions__empty">{t('value.versionEmpty')}</p>
            ) : (
              <ol className="key-versions__timeline">
                {versions.map((version, index) => {
                  const created = versionDate(version.createdAt);
                  const label = t('value.versionNumber', {
                    number: version.versionNo ?? versions.length - index,
                  });
                  const latest = index === 0;
                  const description =
                    version.detail ||
                    t(`history.kind.${version.kind}`, {
                      defaultValue: t('history.kind.other'),
                    });
                  return (
                    <li
                      key={version.id}
                      className={[
                        'key-versions__item',
                        latest ? 'key-versions__item--latest' : '',
                        selectedId === version.id ? 'key-versions__item--selected' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <time
                        className="key-versions__time mono"
                        dateTime={created?.toISOString()}
                      >
                        {versionTime(created, i18n.language)}
                      </time>
                      <span className="key-versions__rail" aria-hidden="true">
                        <span className="key-versions__dot" />
                      </span>
                      <div
                        className="key-versions__card"
                        role="button"
                        tabIndex={0}
                        aria-pressed={selectedId === version.id}
                        onClick={() => setSelectedId(version.id)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setSelectedId(version.id);
                          }
                        }}
                      >
                        <div className="key-versions__card-head">
                          <span className="key-versions__version">{label}</span>
                          {latest ? (
                            <span className="key-versions__badge">{t('value.versionLatest')}</span>
                          ) : null}
                          <span className="key-versions__tag mono">{version.keyType}</span>
                          <span className="mono">{formatBytes(version.size)}</span>
                        </div>
                        {editingNote === version.id ? (
                          <div
                            className="key-versions__note-row key-versions__note-row--edit"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <input
                              className="key-versions__note-input"
                              value={noteDraft}
                              placeholder={t('value.versionNotePlaceholder')}
                              autoFocus
                              onChange={(event) =>
                                setNoteDraft(clampNote(event.target.value, NOTE_LIMIT))
                              }
                              onKeyDown={(event) => {
                                event.stopPropagation();
                                if (event.key === 'Enter') {
                                  event.preventDefault();
                                  void saveNote(version);
                                } else if (event.key === 'Escape') {
                                  cancelNoteEdit();
                                }
                              }}
                            />
                            <span className="key-versions__note-count mono">
                              {Array.from(noteDraft).length}/{NOTE_LIMIT}
                            </span>
                            <IconButton
                              label={t('value.versionNoteSave')}
                              disabled={busy !== null}
                              onClick={() => void saveNote(version)}
                            >
                              <Check size={13} />
                            </IconButton>
                            <IconButton label={t('common.cancel')} onClick={cancelNoteEdit}>
                              <X size={13} />
                            </IconButton>
                          </div>
                        ) : (
                          <div
                            className="key-versions__note-row"
                            onClick={(event) => event.stopPropagation()}
                          >
                            {version.note ? (
                              <>
                                <span className="key-versions__note" data-tooltip={version.note}>
                                  <MessageSquare size={12} aria-hidden="true" />
                                  {shortenNote(version.note, NOTE_PREVIEW)}
                                </span>
                                <IconButton
                                  className="key-versions__note-edit"
                                  label={t('value.versionNoteEdit')}
                                  onClick={() => startNoteEdit(version)}
                                >
                                  <Pencil size={11} />
                                </IconButton>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="key-versions__note-add"
                                onClick={() => startNoteEdit(version)}
                              >
                                <Pencil size={11} />
                                {t('value.versionNoteAdd')}
                              </button>
                            )}
                          </div>
                        )}
                        <div className="key-versions__card-line">
                          <p className="key-versions__desc">{description}</p>
                          <div
                            className="key-versions__actions"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <Button
                              variant="ghost"
                              small
                              icon={<Eye size={13} />}
                              disabled={busy !== null}
                              onClick={() => void openVersion(version, label)}
                            >
                              {t('value.versionView')}
                            </Button>
                            <Popconfirm
                              title={t('value.versionRestoreConfirm')}
                              okText={t('common.ok')}
                              cancelText={t('common.cancel')}
                              onConfirm={() => void restore(version)}
                              disabled={readOnly || busy !== null}
                            >
                              <Button
                                variant="secondary"
                                small
                                icon={<RotateCcw size={13} />}
                                disabled={readOnly || busy !== null}
                              >
                                {t('value.versionRestore')}
                              </Button>
                            </Popconfirm>
                          </div>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        )}

        <footer className="modal__foot">
          {detail ? (
            restoreTarget ? (
              <Popconfirm
                title={t('value.versionRestoreConfirm')}
                okText={t('common.ok')}
                cancelText={t('common.cancel')}
                onConfirm={() => void restore(restoreTarget)}
                disabled={readOnly || busy !== null}
              >
                <Button
                  variant="danger"
                  icon={<RotateCcw size={13} />}
                  disabled={readOnly || busy !== null}
                >
                  {t('value.versionRestore')}
                </Button>
              </Popconfirm>
            ) : null
          ) : (
            <Popconfirm
              title={t('value.versionClearConfirm')}
              okText={t('common.ok')}
              cancelText={t('common.cancel')}
              onConfirm={() => void clear()}
              disabled={versions.length === 0 || busy !== null}
            >
              <Button
                variant="ghost"
                icon={<Trash2 size={13} />}
                disabled={versions.length === 0 || busy !== null}
              >
                {t('value.versionClear')}
              </Button>
            </Popconfirm>
          )}
          <div className="modal__foot-spacer" />
          {detail ? null : (
            <Button variant="ghost" onClick={onClose} data-autofocus>
              {t('common.close')}
            </Button>
          )}
        </footer>
      </div>
    </Modal>
  );
}
