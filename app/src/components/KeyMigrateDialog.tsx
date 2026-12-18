import { ArrowRightLeft } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toIpcError } from '../lib/ipc';
import type { ConnectionProfile, ConnectionRuntime, KeyType } from '../lib/types';
import { useBatchStore } from '../store/batch';
import { useConnectionStore } from '../store/connections';
import { useToastStore } from '../store/toast';
import { DatabaseSelect } from './DatabaseSelect';
import { Button, Field, Modal, Select } from './ui';

interface KeyMigrateDialogProps {
  open: boolean;
  /** Where the key lives; the dialog only ever sends it away from here. */
  profile: ConnectionProfile;
  db: number;
  keyName: string;
  /** The key's type, shown beside its name; null until its value has arrived. */
  keyType?: KeyType | null;
  onClose: () => void;
}

/** The last database a connection keeps: a cluster has one keyspace and refuses
 *  any other number, while a standalone reports how many it holds. */
function lastDb(runtime: ConnectionRuntime | undefined): number {
  if (!runtime || runtime.mode === 'cluster') {
    return 0;
  }
  return Math.max(1, runtime.databases || 16) - 1;
}

/**
 * One key, one destination. The same copy and move the batch panel offers, on
 * a dialog of its own: a single key never has to turn the checkboxes on, and
 * nothing here reads or edits the batch selection. The run is still the
 * backend's job, so it reports in the task list like every other transfer.
 */
export function KeyMigrateDialog({
  open,
  profile,
  db,
  keyName,
  keyType,
  onClose,
}: KeyMigrateDialogProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const profiles = useConnectionStore((state) => state.profiles);
  const runtimes = useConnectionStore((state) => state.runtimes);
  // A dialog opens on the answers most transfers take: a copy that overwrites
  // a same-named key. The destination stays unchosen — its number means
  // something else on every server — and that is the one step left to answer.
  const [action, setAction] = useState<'copy' | 'move'>('copy');
  const [targetConn, setTargetConn] = useState(profile.id);
  const [targetDb, setTargetDb] = useState(-1);
  const [replace, setReplace] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    setAction('copy');
    setTargetConn(profile.id);
    setTargetDb(-1);
    setReplace(true);
    setBusy(false);
  }, [open, profile.id]);

  const across = targetConn !== profile.id;
  // Both ends have to be open, and the destination has to take writes: a
  // read-only connection is a promise made to the server, not a view setting.
  const destinations = profiles.filter(
    (item) => !item.readOnly && runtimes[item.id] !== undefined,
  );
  const last = lastDb(runtimes[targetConn]);
  // A database number means nothing on another server, so only this connection
  // already holds the key that must not be chosen twice.
  const landsElsewhere = across || targetDb !== db;
  const canRun = targetDb >= 0 && landsElsewhere && !busy;

  async function run() {
    if (!canRun) {
      return;
    }
    setBusy(true);
    try {
      await useBatchStore.getState().migrateKey(profile.id, db, keyName, action, {
        targetDb,
        targetConn,
        replace,
      });
      onClose();
      // A database number means something else on another server, so the
      // connection is named whenever the key leaves this one.
      pushToast(
        'success',
        across
          ? t('value.migrateStartedConn', {
              name: profiles.find((item) => item.id === targetConn)?.name ?? '',
              db: targetDb,
            })
          : t('value.migrateStarted', { db: targetDb }),
      );
    } catch (caught) {
      pushToast('error', toIpcError(caught).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      labelledBy="key-migrate-title"
      className="key-op"
    >
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <ArrowRightLeft size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 className="modal__title" id="key-migrate-title">
                {t('value.migrate')}
              </h2>
            </div>
          </div>
          {/* The key line stands on its own below the title, flush with the
              header's left edge rather than tucked under the icon. */}
          <p className="modal__subtitle modal__keyline">
            {keyType ? (
              <span className={`value-type value-type--${keyType}`}>{keyType}</span>
            ) : null}
            <span className="modal__keyname mono" title={keyName}>
              {keyName}
            </span>
          </p>
        </header>

        <div className="modal__body">
          <Field label={t('value.migrateFrom')}>
            <span className="key-migrate__from mono">
              {profile.name} · db{db}
            </span>
          </Field>

          <Field label={t('batch.transferAction')}>
            <div className="batch-segment" role="group" aria-label={t('batch.transferAction')}>
              <button
                type="button"
                className={`batch-segment__opt${action === 'copy' ? ' batch-segment__opt--on' : ''}`}
                aria-pressed={action === 'copy'}
                onClick={() => setAction('copy')}
              >
                {t('batch.copy')}
              </button>
              <button
                type="button"
                className={`batch-segment__opt${action === 'move' ? ' batch-segment__opt--on' : ''}`}
                aria-pressed={action === 'move'}
                disabled={across}
                title={across ? t('batch.acrossCopyOnly') : undefined}
                onClick={() => setAction('move')}
              >
                {t('batch.move')}
              </button>
            </div>
          </Field>

          <div className="key-migrate__ends">
            <Field label={t('batch.targetConn')}>
              <Select
                ariaLabel={t('batch.targetConn')}
                value={targetConn}
                options={destinations.map((item) => ({ value: item.id, label: item.name }))}
                onChange={(next) => {
                  const picked = String(next);
                  setTargetConn(picked);
                  // A number carried over from another server would name a
                  // database that means something else there.
                  setTargetDb(-1);
                  // A move cannot cross connections, so that choice goes with
                  // the connection rather than standing for a copy.
                  if (picked !== profile.id) {
                    setAction('copy');
                  }
                }}
              />
            </Field>
            <Field label={t('batch.targetDb')}>
              <DatabaseSelect
                ariaLabel={t('batch.targetDb')}
                placeholder={t('batch.selectTarget')}
                value={targetDb >= 0 ? targetDb : undefined}
                max={last}
                onChange={(next) => setTargetDb(next)}
              />
            </Field>
          </div>

          <Field label={t('batch.onConflict')} hint={t('batch.conflictHint')}>
            <div className="batch-segment" role="group" aria-label={t('batch.onConflict')}>
              <button
                type="button"
                className={`batch-segment__opt${replace === true ? ' batch-segment__opt--on' : ''}`}
                aria-pressed={replace === true}
                onClick={() => setReplace(true)}
              >
                {t('batch.overwrite')}
              </button>
              <button
                type="button"
                className={`batch-segment__opt${replace === false ? ' batch-segment__opt--on' : ''}`}
                aria-pressed={replace === false}
                onClick={() => setReplace(false)}
              >
                {t('batch.skipExisting')}
              </button>
            </div>
          </Field>
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" loading={busy} disabled={!canRun} onClick={() => void run()}>
            {targetDb >= 0
              ? action === 'move'
                ? t('batch.moveTo', { db: targetDb })
                : t('batch.copyTo', { db: targetDb })
              : action === 'move'
                ? t('batch.move')
                : t('batch.copy')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
