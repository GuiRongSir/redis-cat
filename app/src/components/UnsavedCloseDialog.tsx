import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button, Modal } from './ui';

interface UnsavedCloseDialogProps {
  open: boolean;
  /** What closing would spend, in the caller's own words — a tab, or one row. */
  message: string;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * The one question a close has to ask while an editor still holds a draft.
 *
 * The draft is the reader's work, and neither a tab's × nor a row's should
 * spend it by accident — but it is theirs to lose too, so the way out stays
 * one click away and the destructive one says what it does.
 */
export function UnsavedCloseDialog({ open, message, onCancel, onConfirm }: UnsavedCloseDialogProps) {
  const { t } = useTranslation();
  return (
    <Modal open={open} onClose={onCancel} labelledBy="unsaved-close-title">
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon modal__icon--danger">
              <AlertTriangle size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="unsaved-close-title">
                {t('value.unsavedTitle')}
              </h2>
              <p className="modal__subtitle">{message}</p>
            </div>
          </div>
        </header>
        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" onClick={onConfirm}>
            {t('value.unsavedClose')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
