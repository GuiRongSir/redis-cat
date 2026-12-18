import { CopyPlus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Input } from 'antd';

import { Button, Modal } from './ui';

interface KeyCopyDialogProps {
  open: boolean;
  /** Key being copied; its name is offered as the starting draft. */
  source: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (name: string) => void;
}

/** Ask for the new name before a copy writes anything. */
export function KeyCopyDialog({
  open,
  source,
  busy = false,
  onCancel,
  onConfirm,
}: KeyCopyDialogProps) {
  const { t } = useTranslation();
  const [name, setName] = useState(source);

  useEffect(() => {
    if (open) {
      setName(source);
    }
  }, [open, source]);

  const target = name.trim();
  const valid = target !== '' && target !== source;

  return (
    <Modal open={open} onClose={onCancel} labelledBy="key-copy-title" className="key-op">
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <CopyPlus size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="key-copy-title">
                {t('value.duplicateTitle')}
              </h2>
              <p className="modal__subtitle">{t('value.duplicateSubtitle')}</p>
            </div>
          </div>
        </header>
        <div className="modal__body">
          <label className="key-copy__label" htmlFor="key-copy-name">
            {t('value.duplicateName')}
          </label>
          <Input
            id="key-copy-name"
            className="mono"
            value={name}
            placeholder={t('value.duplicateNamePlaceholder')}
            data-autofocus
            onChange={(event) => setName(event.target.value)}
            onPressEnter={() => valid && !busy && onConfirm(target)}
          />
          <p className="key-copy__hint mono">{source}</p>
        </div>
        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" disabled={!valid || busy} onClick={() => onConfirm(target)}>
            {t('value.duplicate')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
