import { Checkbox, Segmented } from 'antd';
import { AlertTriangle, FileSearch, FolderOpen, Loader2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { baseName } from '../lib/export';
import { formatBytes } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import type {
  ConnectionProfile,
  ImportPolicy,
  MigrationMode,
  RdbRestorePlan,
} from '../lib/types';
import { useArchiveStore } from '../store/archive';
import { useEditionStore } from '../store/edition';
import { useLicenseNoticeStore } from '../store/licenseNotice';
import { LicenseLimitNotice } from './LicenseLimitNotice';
import { Button, Field, Modal } from './ui';

/** Conflict choices, in the order the dialog lists them. A dump read back is
 *  meant to stand in for what the database held, so replacing comes first. */
const POLICIES: ImportPolicy[] = ['replace', 'skip', 'rename'];

/** How a key crosses: the file's own payload, or its elements written again.
 *  Payload first — it is the byte-exact one whenever the destination reads it. */
const MODES: MigrationMode[] = ['payload', 'rebuild'];

interface RdbRestoreDialogProps {
  profile: ConnectionProfile;
  open: boolean;
  onClose: () => void;
}

/**
 * A dump file written back into the instance the maintenance page belongs to.
 *
 * Reading the file is the offline reader's job — the same one the analysis panel
 * draws from — and it happens before anything is decided. The plan is shown, and
 * only its own "restore" button arms the write: the second press is the one that
 * reaches the server.
 */
export function RdbRestoreDialog({ profile, open, onClose }: RdbRestoreDialogProps) {
  const { t } = useTranslation();
  const restoreDump = useArchiveStore((state) => state.restoreDump);
  const limited = useEditionStore((state) => {
    const info = state.info;
    return info !== null && info.limits.rdbRestore > 0;
  });

  const [plan, setPlan] = useState<RdbRestorePlan | null>(null);
  const [policy, setPolicy] = useState<ImportPolicy>('replace');
  const [mode, setMode] = useState<MigrationMode>('payload');
  const [flush, setFlush] = useState(false);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Every opening is a fresh form: a file read for another server belongs to an
  // attempt the person has since walked away from.
  useEffect(() => {
    if (open) {
      setPlan(null);
      setPolicy('replace');
      setMode('payload');
      setFlush(false);
      setArmed(false);
      setBusy(false);
      setError(null);
    }
  }, [open, profile.id]);

  // A file naming a database the destination does not number cannot be written
  // at all, so it is refused before the run instead of halfway through it.
  const wide = useMemo(
    () => (plan ? (plan.databases.find((row) => row.db >= plan.targetDatabases) ?? null) : null),
    [plan],
  );
  const expired = plan?.expiry.past ?? 0;
  const undecoded = plan?.unsupported.length ?? 0;
  const canStart = plan !== null && plan.keys > 0 && wide === null && !busy;

  // What the second press will do, said in one sentence. Emptying comes before
  // the write, so it is the sentence that names it — and neither the sentence
  // nor the button that follows it may read as the ordinary restore.
  const confirmLine = flush
    ? 'restore.flushConfirm'
    : mode === 'rebuild'
      ? 'restore.confirmRebuild'
      : 'restore.confirmLine';

  // Arming is a statement about the form as it stood; a choice that changes what
  // the run destroys has to be read again before it can be confirmed.
  function chooseFlush(next: boolean) {
    setFlush(next);
    setArmed(false);
  }

  async function browse() {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    setArmed(false);
    try {
      const next = await api.rdbRestorePlan(profile.id, t('rdb.filterDump'));
      if (next) {
        setPlan(next);
        // A file holding keys this destination cannot read as payloads is only
        // written by one that rebuilds them; the choice stays the person's.
        setMode(next.rebuildKeys > 0 ? 'rebuild' : 'payload');
      }
    } catch (caught) {
      setError(toIpcError(caught).message);
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    if (!plan || !canStart) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await restoreDump(plan, profile.id, policy, mode, flush);
      // The job reports in the page behind this dialog; the file is read once,
      // so the form is done with it.
      onClose();
    } catch (caught) {
      setBusy(false);
      const failure = toIpcError(caught);
      if (failure.code === 'licenseRequired') {
        // The inline limit notice already on screen is the message; shaking it
        // says the refusal belongs to that limit, not to the file or the server.
        const notice = useLicenseNoticeStore.getState();
        if (notice.inline > 0) {
          notice.nudgeInline();
        } else {
          notice.showBubble(t('errors.licenseRequired'));
        }
        return;
      }
      setError(failure.message);
    }
  }

  function close() {
    if (!busy) {
      onClose();
    }
  }

  return (
    <Modal open={open} onClose={close} labelledBy="rdb-restore-title" className="rdb-restore">
      <div className="modal__panel">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <FileSearch size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 id="rdb-restore-title" className="modal__title">
                {t('restore.title')}
              </h2>
              <p className="modal__subtitle">{t('restore.note')}</p>
            </div>
          </div>
        </header>

        <div className="modal__body rdb-restore__body">
          <Field label={t('restore.filePath')}>
            <div className="file-pick">
              <span
                className={`file-pick__value${plan ? '' : ' file-pick__value--empty'}`}
                title={plan?.path ?? ''}
              >
                {plan ? baseName(plan.path) : t('restore.pathEmpty')}
              </span>
              <Button
                type="button"
                variant="secondary"
                small
                icon={
                  busy ? (
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                  ) : (
                    <FolderOpen size={13} aria-hidden="true" />
                  )
                }
                data-autofocus
                disabled={busy}
                onClick={() => void browse()}
              >
                {plan ? t('restore.again') : t('restore.browse')}
              </Button>
            </div>
          </Field>

          {plan ? (
            <>
              <dl className="status-panel__metrics rdb-restore__metrics">
                <div className="status-metric">
                  <dt>{t('rdb.statKeys')}</dt>
                  <dd>{plan.keys.toLocaleString()}</dd>
                </div>
                <div className="status-metric">
                  <dt>{t('rdb.statBytes')}</dt>
                  <dd>{formatBytes(plan.fileSize)}</dd>
                </div>
                <div className="status-metric">
                  <dt>{t('rdb.statVersion')}</dt>
                  <dd>{plan.version}</dd>
                </div>
                <div className="status-metric">
                  <dt>{t('restore.expired')}</dt>
                  <dd>{expired.toLocaleString()}</dd>
                </div>
              </dl>

              <ul className="rdb-restore__dbs">
                {plan.databases
                  .filter((row) => row.keys > 0)
                  .map((row) => (
                    <li
                      key={row.db}
                      className={`rdb-restore__db${
                        row.db >= plan.targetDatabases ? ' rdb-restore__db--wide' : ''
                      }`}
                    >
                      <span className="mono">db{row.db}</span>
                      <span>{t('restore.dbKeys', { keys: row.keys.toLocaleString() })}</span>
                    </li>
                  ))}
              </ul>

              {wide ? (
                <p className="modal__error" role="alert">
                  {t('restore.tooWide', {
                    db: wide.db,
                    name: profile.name,
                    databases: plan.targetDatabases,
                  })}
                </p>
              ) : null}
              {plan.incomplete ? (
                <p className="rdb-restore__warn">
                  {t('restore.incomplete', { reason: plan.incomplete })}
                </p>
              ) : null}
              {undecoded > 0 ? (
                <p className="rdb-restore__warn">
                  {t('restore.undecoded', { total: undecoded.toLocaleString() })}
                </p>
              ) : null}
              {expired > 0 ? (
                <p className="rdb-restore__warn">
                  {t('restore.expiredNote', { total: expired.toLocaleString() })}
                </p>
              ) : null}
              {plan.targetVersion === null ? (
                <p className="rdb-restore__warn">{t('restore.versionUnknown')}</p>
              ) : null}
              {plan.rebuildKeys > 0 ? (
                <div className="rdb-restore__warn">
                  <p>
                    {t('restore.beyond', {
                      keys: plan.rebuildKeys.toLocaleString(),
                      name: profile.name,
                      version: plan.targetVersion ?? '',
                    })}
                  </p>
                  <ul className="rdb-restore__codes">
                    {plan.rebuildCodes.map((row) => (
                      <li key={row.code}>
                        <span className="mono">{row.keyType}</span>
                        <span className="mono">{row.encoding}</span>
                        <span>{t('restore.beyondKeys', { keys: row.keys.toLocaleString() })}</span>
                        {row.rebuildable ? null : (
                          <span className="rdb-restore__stuck">{t('restore.beyondStuck')}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="import-keys__group">
                <span className="field__label">{t('restore.mode')}</span>
                <Segmented
                  className="settings__segment"
                  aria-label={t('restore.mode')}
                  value={mode}
                  options={MODES.map((option) => ({
                    value: option,
                    label: t(`restore.modeChoice.${option}`),
                  }))}
                  onChange={(value) => setMode(value as MigrationMode)}
                />
              </div>
              {mode === 'payload' && plan.rebuildKeys > 0 ? (
                <p className="rdb-restore__warn">{t('restore.payloadRefused')}</p>
              ) : null}
              {mode === 'rebuild' ? (
                <p className="rdb-restore__warn">{t('migrate.rebuildLimits')}</p>
              ) : null}

              <div className="import-keys__group">
                <span className="field__label">{t('archive.conflict')}</span>
                <Segmented
                  className="settings__segment"
                  aria-label={t('archive.conflict')}
                  value={policy}
                  options={POLICIES.map((option) => ({
                    value: option,
                    label: t(`archive.conflictChoice.${option}`),
                  }))}
                  onChange={(value) => setPolicy(value as ImportPolicy)}
                />
              </div>

              <div className="rdb-restore__flush">
                <Checkbox
                  className="rdb-restore__flush-check"
                  checked={flush}
                  disabled={busy}
                  onChange={(event) => chooseFlush(event.target.checked)}
                >
                  {t('restore.flush')}
                </Checkbox>
                {flush ? (
                  <p className="rdb-restore__alert" role="alert">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>{t('restore.flushWarn', { name: profile.name })}</span>
                  </p>
                ) : null}
              </div>
            </>
          ) : null}

          {error ? (
            <p className="modal__error" role="alert">
              {error}
            </p>
          ) : null}
          {limited ? (
            <LicenseLimitNotice text={t('settings.licenseLimitRdbRestore')} />
          ) : null}
        </div>

        <footer className="modal__foot">
          {armed && plan ? (
            <p
              className={`rdb-restore__confirm${
                flush ? ' rdb-restore__confirm--danger' : ''
              }`}
            >
              <AlertTriangle size={13} aria-hidden="true" />
              {t(confirmLine, {
                name: profile.name,
                keys: plan.keys.toLocaleString(),
              })}
            </p>
          ) : (
            <div className="modal__foot-spacer" />
          )}
          {armed ? (
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setArmed(false)}>
                {t('restore.back')}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={busy}
                icon={busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : undefined}
                onClick={() => void start()}
              >
                {t(flush ? 'restore.confirmFlush' : 'restore.confirm')}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={close}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant={flush ? 'danger' : 'primary'}
                disabled={!canStart}
                onClick={() => setArmed(true)}
              >
                {plan
                  ? t(flush ? 'restore.startFlush' : 'restore.start', {
                      keys: plan.keys.toLocaleString(),
                    })
                  : t('restore.startEmpty')}
              </Button>
            </>
          )}
        </footer>
      </div>
    </Modal>
  );
}
