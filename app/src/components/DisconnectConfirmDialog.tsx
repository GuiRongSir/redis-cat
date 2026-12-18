import { PowerOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ConnectionProfile } from '../lib/types';
import { Button, Modal } from './ui';

interface DisconnectConfirmDialogProps {
  profile: ConnectionProfile | null;
  busy: boolean;
  /** Shown inside the panel, so a failure keeps the dialog open on its retry. */
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Every way of ending a session — the tab's ✕, the sub-page bar's close, the
 * sidebar action, the info page's button — lands here first. A live session is
 * not a page you can reopen by clicking: the scan position, the console's
 * history and whatever was half-typed go with it, so it asks like a write.
 */
export function DisconnectConfirmDialog({
  profile,
  busy,
  error = null,
  onCancel,
  onConfirm,
}: DisconnectConfirmDialogProps) {
  const { t } = useTranslation();

  return (
    <Modal
      open={Boolean(profile)}
      onClose={() => {
        if (!busy) {
          onCancel();
        }
      }}
      labelledBy="confirm-disconnect-title"
    >
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <PowerOff size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="confirm-disconnect-title">
                {t('confirm.disconnectTitle')}
              </h2>
              <p className="modal__subtitle">
                {profile ? t('confirm.disconnectBody', { name: profile.name }) : null}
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
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" icon={<PowerOff size={14} />} loading={busy} onClick={onConfirm}>
            {t('confirm.disconnectAction')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
