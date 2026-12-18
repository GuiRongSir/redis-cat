import { RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button, Modal } from './ui';

interface ResetCommandDialogProps {
  open: boolean;
  /** The connection the command resets, for the title to name it. */
  name: string;
  /** Database the console returns to, already named the way the browser names it. */
  database: string;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * `RESET` (Redis 6.2+) wipes the connection's own state, not the data — and one
 * of the things it wipes is where that socket stands and who it authenticated
 * as, which is exactly what this app's cached session is built on. A prompt-line
 * confirmation is too small for that list, so the command asks here before it is
 * sent at all.
 */
export function ResetCommandDialog({
  open,
  name,
  database,
  onCancel,
  onConfirm,
}: ResetCommandDialogProps) {
  const { t } = useTranslation();

  return (
    <Modal open={open} onClose={onCancel} labelledBy="reset-command-title">
      <div className="modal__panel modal__panel--compact console-reset">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon modal__icon--danger">
              <RotateCcw size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 id="reset-command-title" className="modal__title">
                {t('console.resetTitle')}
              </h2>
              <p className="modal__subtitle">{t('console.resetBody', { name })}</p>
            </div>
          </div>
        </header>

        <div className="modal__body">
          <ul className="console-reset__items">
            {t('console.resetItems')
              .split('\n')
              .map((item) => (
                <li key={item}>{item}</li>
              ))}
          </ul>
          <p className="console-reset__note">{t('console.resetNote', { database })}</p>
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" onClick={onCancel} data-autofocus>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" icon={<RotateCcw size={14} />} onClick={onConfirm}>
            {t('console.resetAction')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
