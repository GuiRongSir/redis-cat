import { AlertTriangle, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ConnectionProfile } from '../lib/types';
import { Button, Modal } from './ui';

interface ConfirmDeleteDialogProps {
  profile: ConnectionProfile | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDeleteDialog({
  profile,
  busy,
  onCancel,
  onConfirm,
}: ConfirmDeleteDialogProps) {
  const { t } = useTranslation();

  return (
    <Modal
      open={Boolean(profile)}
      onClose={() => {
        if (!busy) {
          onCancel();
        }
      }}
      labelledBy="confirm-delete-title"
    >
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon modal__icon--danger">
              <AlertTriangle size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="confirm-delete-title">
                {t('confirm.deleteTitle')}
              </h2>
              <p className="modal__subtitle">
                {profile ? t('confirm.deleteBody', { name: profile.name }) : null}
              </p>
            </div>
          </div>
        </header>
        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" icon={<Trash2 size={14} />} loading={busy} onClick={onConfirm}>
            {t('confirm.deleteAction')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
