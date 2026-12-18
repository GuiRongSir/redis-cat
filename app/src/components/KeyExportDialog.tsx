import { Download } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { keyArchiveName } from '../lib/archive';
import { api, toIpcError } from '../lib/ipc';
import type { ArchiveFormat, KeyType } from '../lib/types';
import { useArchiveStore } from '../store/archive';
import { useToastStore } from '../store/toast';
import { ExportFormatPicker } from './ExportFormatPicker';
import { SavePathField } from './SavePathField';
import { Button, Modal } from './ui';

interface KeyExportDialogProps {
  open: boolean;
  connectionId: string;
  db: number;
  keyName: string;
  /** The key's type, shown beside its name; null until its value has arrived. */
  keyType?: KeyType | null;
  connectionName?: string;
  onClose: () => void;
}

/** Asks which shape a single key should be written in, then starts the job. */
export function KeyExportDialog({
  open,
  connectionId,
  db,
  keyName,
  keyType,
  connectionName,
  onClose,
}: KeyExportDialogProps) {
  const { t } = useTranslation();
  const [format, setFormat] = useState<ArchiveFormat>('dump');
  const [busy, setBusy] = useState(false);
  // The destination is asked for here, before the dialog closes, so the answer
  // lands in the panel instead of a save sheet raised over a run already begun.
  const [path, setPath] = useState('');
  const [edited, setEdited] = useState(false);
  const [clock, setClock] = useState(() => Date.now());

  useEffect(() => {
    if (open) {
      setFormat('dump');
      setEdited(false);
      setClock(Date.now());
    }
  }, [open]);

  // The suggested name follows the format as long as the reader has left the
  // path alone; once they typed their own, the format stops moving it.
  useEffect(() => {
    if (!open || edited) {
      return;
    }
    const name = keyArchiveName(keyName, db, clock, format, connectionName);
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
  }, [open, edited, format, keyName, db, clock, connectionName]);

  async function exportKey() {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await useArchiveStore.getState().startExport({
        connectionId,
        db,
        keys: [keyName],
        format,
        label: keyName,
        connectionName,
        filterLabel: t('archive.filter'),
        path: path.trim() || null,
      });
      onClose();
    } catch (error) {
      useToastStore.getState().push('error', toIpcError(error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} labelledBy="key-export-title" className="key-op">
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <Download size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 className="modal__title" id="key-export-title">
                {t('value.export')}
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
          <ExportFormatPicker value={format} onChange={setFormat} />
          <SavePathField
            value={path}
            fileName={keyArchiveName(keyName, db, clock, format, connectionName)}
            disabled={busy}
            onChange={(next) => {
              setEdited(true);
              setPath(next);
            }}
          />
        </div>
        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            icon={<Download size={13} aria-hidden="true" />}
            loading={busy}
            onClick={() => void exportKey()}
          >
            {t('value.export')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
