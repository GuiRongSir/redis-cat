import { AlertTriangle, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { AclDeleteImpact } from '../lib/acl';
import { Button, Modal } from './ui';

interface DeleteAccountDialogProps {
  /** The account awaiting the decision; the dialog stays closed while it is null. */
  name: string | null;
  /** Who is connected under it. `null` means the server would not say, which the
   * dialog has to admit rather than fall silent about — a missing check is not
   * the same sight as a clean one. */
  impact: AclDeleteImpact | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * The confirmation in front of `ACL DELUSER`.
 *
 * A delete is not quiet: the connections running under the account are closed by
 * it and cannot authenticate again, so the dialog names them instead of asking a
 * blind question. Nothing here is a form — an Enter must not be able to remove an
 * account, which is why the two answers are buttons.
 */
export function DeleteAccountDialog({
  name,
  impact,
  busy,
  error,
  onCancel,
  onConfirm,
}: DeleteAccountDialogProps) {
  const { t } = useTranslation();

  return (
    <Modal
      open={name !== null}
      onClose={busy ? () => {} : onCancel}
      labelledBy="acl-delete-title"
    >
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon modal__icon--danger">
              <AlertTriangle size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="acl-delete-title">
                {name ? t('acl.delete.title', { name }) : null}
              </h2>
              <p className="modal__subtitle">{t('acl.delete.effect')}</p>
            </div>
          </div>
        </header>

        <div className="modal__body acl-cut">
          {impact === null ? (
            <p className="acl-cut__unknown">{t('acl.delete.unknown')}</p>
          ) : impact.total > 0 ? (
            <>
              <p className="acl-cut__head">{t('acl.delete.using', { total: impact.total })}</p>
              <div className="acl-cut__list">
                {impact.addrs.map((addr) => (
                  <code key={addr} className="acl-chip">
                    {addr}
                  </code>
                ))}
                {impact.hidden > 0 ? (
                  <code className="acl-chip acl-chip--more">
                    {t('acl.delete.more', { total: impact.hidden })}
                  </code>
                ) : null}
              </div>
              <p className="acl-cut__drop">{t('acl.delete.drop')}</p>
            </>
          ) : (
            <p className="acl-cut__idle">{t('acl.delete.idle')}</p>
          )}
          {error ? (
            <p className="modal__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="danger"
            icon={<Trash2 size={14} />}
            loading={busy}
            onClick={onConfirm}
          >
            {t('acl.delete.action')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
