import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useKeyspaceStore } from '../store/keyspace';
import { Button, Modal } from './ui';

interface FlushDbDialogProps {
  connectionId: string;
  /** Database the toolbar belongs to. */
  db: number;
  /** Last known key count, shown before the irreversible delete. */
  keyCount: number | null;
  open: boolean;
  onClose: () => void;
  /** Called after the backend emptied the database. */
  onFlushed: () => void;
}

/** Confirms `FLUSHDB` for one database; the only place the client wipes a db. */
export function FlushDbDialog({
  connectionId,
  db,
  keyCount,
  open,
  onClose,
  onFlushed,
}: FlushDbDialogProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setError(null);
    }
  }, [open]);

  async function flush() {
    if (busy) {
      return;
    }
    setBusy(true);
    const ok = await useKeyspaceStore.getState().flush(connectionId, db);
    setBusy(false);
    if (ok) {
      onFlushed();
      onClose();
      return;
    }
    setError(useKeyspaceStore.getState().conns[connectionId]?.error ?? t('errors.serverError'));
  }

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      labelledBy="flush-db-title"
      className="flush-db"
    >
      <form
        className="modal__panel modal__panel--compact"
        onSubmit={(event) => {
          event.preventDefault();
          void flush();
        }}
      >
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon modal__icon--danger">
              <Trash2 size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 id="flush-db-title" className="modal__title">
                {t('keyspace.flushTitle', { db })}
              </h2>
              <p className="modal__subtitle">
                {keyCount === null
                  ? t('keyspace.flushBodyUnknown')
                  : t('keyspace.flushBody', { keys: keyCount.toLocaleString() })}
              </p>
            </div>
          </div>
        </header>

        {error ? (
          <div className="modal__body">
            <p className="modal__error" role="alert">
              {error}
            </p>
          </div>
        ) : null}

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="danger" loading={busy}>
            {t('keyspace.flushConfirm')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
